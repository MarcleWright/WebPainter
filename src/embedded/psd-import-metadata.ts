import { Reader } from '../psd/binary';
import type { InfoBlock } from '../psd/container';
import type { Txt2Text } from '../psd/txt2';
import type { PsdImportNotice } from './psd-import-contract';
import { requirePsd } from './psd-import-errors';
import type { LayerFacts } from './psd-import-structure';
import { readTySh, verifyTxt2 } from './psd-import-text';
import { ADOBE_ICC_DEFAULT, ADOBE_COMPOSITOR_DEFAULT, ADOBE_PRINT_HALFTONE_DEFAULT, ADOBE_PRINT_TRANSFER_DEFAULT } from './psd-import-adobe-defaults';

const metadataLimit = 4 * 1024 * 1024;
const metadataBlocks = 512;
export const supportedLayerBlendKeys = new Set(['pass', 'norm', 'diss', 'dark', 'mul ', 'idiv', 'lbrn', 'dkCl', 'lite', 'scrn', 'div ', 'lddg', 'lgCl',
  'over', 'sLit', 'hLit', 'vLit', 'lLit', 'pLit', 'hMix', 'diff', 'smud', 'fsub', 'fdiv', 'hue ', 'sat ', 'colr', 'lum ']);
const sourceResources = new Set([1008, 1011, 1028, 1034, 1035, 1044, 1057, 1058, 1059, 1061]);
const previewResources = new Set([1033, 1036]);
// Photoshop print, interaction, selection and display-panel state. None is sent to ag-psd.
const compatibilityResources = new Set([1024, 1026, 1050, 1054, 1062, 1064, 1069, 1072, 1082, 1083, 1088, 1092, 1097, 10000]);
const transparentQuickMaskNames = ['06517569636b20', '0a517569636b204d61736b', '06cdb8c3f7b6c8'];
const transparentQuickMaskUnicode = ['00000004900f660e5ea60000', '00000005006d00610073006b0000',
  '0000000b0051007500690063006b0020004d00610073006b0000'];

function bytesAre(bytes: Uint8Array, hex: string) {
  if (bytes.length * 2 !== hex.length) return false;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)) return false;
  return true;
}

function trailingZeros(r: Reader, limit: number) {
  requirePsd(r.remaining <= limit && r.bytesN(r.remaining).every(value => value === 0), 'Invalid PSD metadata padding.');
}

function validateIcc(bytes: Uint8Array) {
  const r = new Reader(bytes);
  requirePsd(bytes.length >= 132 && r.u32() === bytes.length, 'ICC profile length does not match the resource.');
  r.skip(12);
  requirePsd(r.sig() === 'RGB ', 'Only an RGB ICC profile is supported.', 'unsupported');
  r.skip(16);
  requirePsd(r.sig() === 'acsp', 'Invalid embedded ICC header.');
  r.offset = 128;
  const count = r.u32(), names = new Set<string>(), dataStart = 132 + count * 12;
  requirePsd(count > 0 && count <= 200 && dataStart <= bytes.length, 'Invalid ICC tag table.');
  for (let i = 0; i < count; i++) {
    const name = r.sig(), offset = r.u32(), size = r.u32();
    requirePsd(!names.has(name) && offset % 4 === 0 && offset >= dataStart && size >= 8 && offset + size <= bytes.length, 'Invalid ICC tag.');
    names.add(name);
    if (name !== 'desc') continue;
    const info = new Reader(bytes.subarray(offset, offset + size)), type = info.sig();
    info.skip(4);
    if (type === 'desc') {
      const length = info.u32();
      requirePsd(length > 0 && length <= 1000 && length <= info.remaining, 'Invalid ICC text description.');
    } else if (type === 'mluc') {
      const total = info.u32(), entrySize = info.u32();
      requirePsd(total > 0 && total <= 128 && entrySize === 12 && info.remaining >= total * entrySize, 'Invalid ICC localized description.');
      for (let entry = 0; entry < total; entry++) {
        info.skip(4);
        const length = info.u32(), position = info.u32();
        requirePsd(length % 2 === 0 && length <= 2000 && position >= 16 + total * 12 && position + length <= size, 'Invalid ICC description string.');
      }
    } else requirePsd(false, 'Unsupported ICC description format.', 'unsupported');
  }
}

function validateResolution(bytes: Uint8Array) {
  const r = new Reader(bytes);
  requirePsd(bytes.length === 16, 'Invalid PSD resolution resource.');
  for (let axis = 0; axis < 2; axis++) {
    const resolution = r.u32() / 65536, unit = r.u16(), dimensionUnit = r.u16();
    const points = resolution * (unit === 2 ? 2.54 : 1);
    requirePsd(points >= 1 && points <= 9600 && [1, 2].includes(unit) && dimensionUnit >= 1 && dimensionUnit <= 5,
      'Unsupported PSD resolution.', 'unsupported');
  }
}

function validateGuides(bytes: Uint8Array) {
  const r = new Reader(bytes);
  requirePsd(r.u32() === 1, 'Unsupported PSD guide resource.');
  const x = r.u32(), y = r.u32(), count = r.u32();
  requirePsd(x > 0 && x <= 32000000 && y > 0 && y <= 32000000 && count <= 1024 && r.remaining === count * 5,
    'Invalid PSD guide resource.');
  for (let i = 0; i < count; i++) requirePsd(r.u32() <= 320000000 && r.u8() <= 1, 'Invalid PSD guide.');
}

function readLayerName(r: Reader) {
  const count = r.u32();
  requirePsd(count <= 1001 && count * 2 <= r.remaining, 'Invalid PSD Unicode layer name.');
  const data = r.bytesN(count * 2);
  trailingZeros(r, 3);
  // Adobe occasionally omits the terminator, and the mapper removes a terminating NUL.
  const name = new TextDecoder('utf-16be', { fatal: true, ignoreBOM: true }).decode(data).replace(/\0$/, '');
  requirePsd(name.length <= 1000 && !name.includes('\0'), 'Invalid PSD Unicode layer name.');
  return name;
}

function validateCurves(r: Reader) {
  requirePsd(r.u8() === 0 && r.u16() === 1 && r.u16() === 0, 'Unsupported PSD Curves revision.', 'unsupported');
  const flags = r.u16();
  requirePsd(flags > 0 && flags <= 15, 'Unsupported PSD Curves channels.', 'unsupported');
  const curves = new Map<number, string>();
  const readCurve = () => {
    const count = r.u16();
    requirePsd(count >= 2 && count <= 256, 'Invalid PSD curve knot count.');
    let previous = -1;
    const points: number[] = [];
    for (let i = 0; i < count; i++) {
      const y = r.u16(), x = r.u16();
      requirePsd(x > previous && x <= 255 && y <= 255, 'Invalid PSD curve point.');
      previous = x;
      points.push(y * 256 + x);
    }
    return points.join(',');
  };
  for (let channel = 0; channel < 4; channel++) if (flags & (1 << channel)) curves.set(channel, readCurve());
  if (r.remaining > 3) {
    requirePsd(r.sig() === 'Crv ' && r.u16() === 4 && r.u16() === 0 && r.u16() === curves.size,
      'Unknown supplemental PSD curves data.', 'unsupported');
    const seen = new Set<number>();
    for (let i = 0; i < curves.size; i++) {
      const channel = r.u16();
      requirePsd(!seen.has(channel) && curves.get(channel) === readCurve(), 'Conflicting PSD Curves information.', 'unsupported');
      seen.add(channel);
    }
  }
  trailingZeros(r, 3);
}

function validateVectorMask(r: Reader) {
  const version = r.u32(), flags = r.u32();
  requirePsd(version === 3 && (flags & ~7) === 0 && ((r.remaining % 26) <= 3) &&
    Math.floor(r.remaining / 26) <= 4096, 'Invalid PSD vector mask.');
  let needed = 0, closed = false, paths = 0, initialFill = false, fillRule = false, pathRule: boolean | undefined;
  while (r.remaining >= 26) {
    const selector = r.u16(), record = new Reader(r.bytesN(24));
    if (selector === 6 || selector === 8) {
      requirePsd(!needed && ((selector === 6 && !fillRule) || (selector === 8 && !initialFill)), 'Invalid PSD vector mask scaffold.');
      if (selector === 6) fillRule = true;
      else {
        initialFill = true;
        requirePsd(record.u16() === 0, 'Unsupported initial vector mask fill.', 'unsupported');
      }
      trailingZeros(record, 24);
    } else if (selector === 0 || selector === 3) {
      requirePsd(needed === 0 && ++paths <= 256, 'Invalid PSD vector mask subpath.');
      needed = record.u16();
      const operation = record.u16();
      const rule = record.u16();
      closed = selector === 0;
      const nonzero = rule === 2;
      requirePsd(needed >= 2 && operation <= 3 && rule <= 2 && (pathRule === undefined || nonzero === pathRule),
        'Unsupported PSD vector mask operation or fill rule.', 'unsupported');
      pathRule = nonzero;
      trailingZeros(record, 18);
    } else {
      requirePsd(needed > 0 && (closed ? selector === 1 || selector === 2 : selector === 4 || selector === 5),
        'Unexpected PSD vector-mask record.', 'unsupported');
      needed--;
    }
  }
  requirePsd(!needed && paths > 0, 'Incomplete PSD vector mask.');
  trailingZeros(r, 3);
  return { enabled: !(flags & 4), invert: Boolean(flags & 1), linked: !(flags & 2) };
}

function validateLayerMetadata(r: Reader) {
  // Verified Photoshop layer timestamps; other shmd subtypes can carry rendering information.
  requirePsd(r.u32() === 1 && r.sig() === '8BIM' && r.sig() === 'cust' && r.u32() === 0,
    'Unknown PSD layer metadata subtype.', 'unsupported');
  const b = new Reader(r.bytesN(r.u32()));
  requirePsd(b.u32() === 16 && b.u32() === 1 && b.u16() === 0 && b.u32() === 8 && b.sig() === 'meta' && b.sig() === 'data' &&
    b.u32() === 1 && b.u32() === 9 && b.sig() === 'laye' && b.sig() === 'rTim' && b.u8() === 101 && b.sig() === 'doub',
    'Unknown Photoshop layer timestamp metadata.', 'unsupported');
  const time = new DataView(b.bytes.buffer, b.bytes.byteOffset, b.length).getFloat64(b.offset);
  b.skip(8);
  requirePsd(Number.isFinite(time), 'Invalid Photoshop layer timestamp.');
  trailingZeros(b, 3);
  trailingZeros(r, 3);
}

export class PsdImportMetadata {
  readonly notices = new Set<PsdImportNotice>();
  txt2?: Txt2Text[];
  private readonly resources = new Set<number>();
  private readonly quickMask = new Set<number>();
  private readonly layerIds = new Set<number>();
  private readonly textBudget = { remaining: 16000 };
  private bytes = 0;
  private blocks = 0;
  private tagged = false;
  private untagged = false;

  account(bytes: number, block = true) {
    if (block) this.blocks++;
    this.bytes += bytes;
    requirePsd(this.bytes <= metadataLimit && this.blocks <= metadataBlocks, 'PSD metadata exceeds the import limits.', 'limit');
  }

  resource(id: number, bytes: Uint8Array): boolean {
    requirePsd(!this.resources.has(id), 'Duplicate PSD image resource.');
    this.resources.add(id);
    if (sourceResources.has(id)) { this.notices.add('source-metadata-omitted'); return false; }
    if (previewResources.has(id)) { this.notices.add('preview-omitted'); return false; }
    if (compatibilityResources.has(id)) { this.notices.add('compatibility-resources-omitted'); return false; }
    switch (id) {
      case 1005: validateResolution(bytes); return true;
      case 1010:
        requirePsd(bytesAre(bytes, '0000ffffffffffff0000'), 'Non-default Photoshop background metadata is unsupported.', 'unsupported');
        this.notices.add('compatibility-resources-omitted');
        return false;
      case 1032:
        validateGuides(bytes);
        this.notices.add('compatibility-resources-omitted'); // Guides survive; the source grid stays omitted.
        return true;
      case 1039: validateIcc(bytes); this.tagged = true; return true;
      case 1041:
        requirePsd(bytes.length === 1 && bytes[0] <= 1, 'Invalid PSD untagged profile flag.');
        this.untagged = bytes[0] === 1;
        return true;
      case 1060:
        // Ordinary XMP is source metadata, but Celenne uses this field for editable layout.
        requirePsd(!new TextDecoder().decode(bytes).includes('<celenne:text'), 'Private Photoshop text-layout metadata is unsupported.', 'unsupported');
        this.notices.add('source-metadata-omitted');
        return false;
      case 1037:
      case 1049: {
        const r = new Reader(bytes);
        requirePsd(bytes.length === 4 && Math.abs(r.i32()) <= (id === 1037 ? 360 : 90), 'Invalid PSD lighting setting.');
        return true;
      }
      case 1006:
      case 1045:
      case 1053:
      case 1077: {
        if (!bytes.length) return false;
        const expected = id === 1006 ? transparentQuickMaskNames : id === 1045 ? transparentQuickMaskUnicode :
          id === 1053 ? ['00000000'] : ['000000010000ffff000000000000006401'];
        requirePsd(expected.some(value => bytesAre(bytes, value)), 'Named alpha or spot channels are unsupported.', 'unsupported');
        this.quickMask.add(id);
        return false;
      }
      case 1013:
      case 1016:
        requirePsd(bytesAre(bytes, id === 1013 ? ADOBE_PRINT_HALFTONE_DEFAULT : ADOBE_PRINT_TRANSFER_DEFAULT),
          'Non-default Photoshop print transfer data is unsupported.', 'unsupported');
        this.notices.add('compatibility-resources-omitted');
        return false;
      default: requirePsd(false, `Unsupported PSD image resource ${id}.`, 'unsupported');
    }
  }

  completeResources() {
    requirePsd(!(this.tagged && this.untagged), 'Contradictory PSD color-profile resources.');
    requirePsd(!this.quickMask.size || this.quickMask.size === 4, 'Conflicting alpha or spot resource metadata.', 'unsupported');
    if (this.quickMask.size) this.notices.add('compatibility-resources-omitted');
  }

  globalMask(bytes: Uint8Array) {
    if (!bytes.length) return;
    requirePsd(bytesAre(bytes, '0000ffff000000000000003280000000'), 'A non-default PSD global layer mask is unsupported.', 'unsupported');
    this.notices.add('compatibility-resources-omitted');
  }

  globalBlocks(blocks: InfoBlock[], layers: LayerFacts[]): InfoBlock[] {
    const text = layers.flatMap(layer => layer.text ? [layer.text] : []);
    requirePsd(new Set(text.map(entry => entry.index)).size === text.length, 'Duplicate PSD text index.');
    return blocks.filter(({ key, data }) => {
      switch (key) {
        case 'Txt2':
          this.txt2 = verifyTxt2(data, text, this.textBudget);
          return false;
        case 'CAI ':
        case 'GenI': this.notices.add('source-metadata-omitted'); return false;
        case 'Patt':
          requirePsd(!data.length, 'PSD patterns are unsupported.', 'unsupported'); break;
        case 'OCIO':
          requirePsd(bytesAre(data, ADOBE_ICC_DEFAULT), 'Non-default PSD color management is unsupported.', 'unsupported'); break;
        case 'cinf':
          requirePsd(bytesAre(data, ADOBE_COMPOSITOR_DEFAULT), 'Unknown Photoshop compositor settings are unsupported.', 'unsupported'); break;
        case 'FMsk':
          requirePsd(bytesAre(data, '0000ffff0000000000000032'), 'Non-default PSD filter mask is unsupported.', 'unsupported'); break;
        default: requirePsd(false, `Unsupported PSD document block ${key}.`, 'unsupported');
      }
      this.notices.add('compatibility-resources-omitted');
      return false;
    });
  }

  layerBlocks(blocks: InfoBlock[], layer: LayerFacts): InfoBlock[] {
    const names = blocks.filter(block => block.key === 'luni');
    if (names.length) layer.name = readLayerName(new Reader(names[0].data));
    const keys = new Set(blocks.map(block => block.key));
    requirePsd(!(keys.has('vmsk') && keys.has('vsms')) && !(keys.has('lsct') && keys.has('lsdk')) &&
      Number(keys.has('TySh')) + Number(keys.has('curv')) + Number(keys.has('lsct') || keys.has('lsdk')) <= 1,
      'PSD layer declares incompatible layer features.', 'unsupported', layer.name);
    return blocks.filter(block => {
      const { key, data } = block;
      const r = new Reader(data);
      switch (key) {
        case 'luni': return true;
        case 'lyid': {
          const id = r.u32();
          requirePsd(!this.layerIds.has(id) && r.remaining === 0, 'Invalid or duplicate PSD layer identifier.');
          this.layerIds.add(id);
          return true;
        }
        case 'lsct':
        case 'lsdk':
          layer.section = r.u32();
          requirePsd([1, 2, 3].includes(layer.section), 'Unknown PSD layer section type.');
          if (r.remaining) {
            requirePsd(layer.section !== 3 && r.sig() === '8BIM' && supportedLayerBlendKeys.has(r.sig()),
              'Unsupported PSD group blending.', 'unsupported', layer.name);
            if (r.remaining) requirePsd(r.u32() === 0, 'Unsupported PSD group section subtype.', 'unsupported', layer.name);
          }
          requirePsd(!r.remaining, 'Invalid PSD layer section block.');
          return true;
        case 'lspf': requirePsd(data.length === 4 && r.u32() <= 15, 'Unsupported PSD layer locks.', 'unsupported', layer.name); return true;
        case 'lclr':
          requirePsd(data.length === 8 && r.u16() <= 7, 'Unsupported PSD layer color label.', 'unsupported', layer.name);
          trailingZeros(r, 6); return true;
        case 'clbl':
        case 'infx':
        case 'knko':
        case 'tsly':
          requirePsd(bytesAre(data, key === 'clbl' || key === 'tsly' ? '01000000' : '00000000'), 'Non-default PSD layer blending options are unsupported.', 'unsupported', layer.name);
          return true;
        case 'iOpa': requirePsd(data.length === 4, 'Invalid PSD fill opacity.'); r.u8(); trailingZeros(r, 3); return true;
        case 'fxrp':
          requirePsd(bytesAre(data, '00000000000000000000000000000000'), 'Non-default PSD layer reference point is unsupported.', 'unsupported', layer.name);
          this.notices.add('compatibility-resources-omitted'); return false;
        case 'lnsr':
          requirePsd(data.length === 4, 'Invalid Photoshop layer name-source block.');
          this.notices.add('source-metadata-omitted'); return false;
        case 'shmd':
          validateLayerMetadata(r); this.notices.add('source-metadata-omitted'); return false;
        case 'curv':
          validateCurves(r); layer.kind = 'adjustment'; return true;
        case 'TySh': {
          const text = readTySh(data, this.textBudget);
          block.data = text.data;
          layer.text = text.text;
          layer.kind = 'text';
          return true;
        }
        case 'vmsk':
        case 'vsms':
          layer.vectorMask = validateVectorMask(r); return true;
        default: requirePsd(false, `Unsupported PSD layer block ${key}.`, 'unsupported', layer.name);
      }
    });
  }
}
