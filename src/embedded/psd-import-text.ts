import { Reader } from '../psd/binary';
import { txt2Texts, type T2, type T2Dict } from '../psd/txt2';
import { requirePsd } from './psd-import-errors';

const maxBlock = 1024 * 1024;
const maxString = 64 * 1024;
const maxDepth = 16;
const maxTxt2Depth = 24;
const unsafe = new Set(['__proto__', 'prototype', 'constructor']);
const ascii = new TextDecoder('latin1');
const utf16 = new TextDecoder('utf-16be', { fatal: true, ignoreBOM: true });
const whitespace = (byte: number) => byte === 9 || byte === 10 || byte === 13 || byte === 32;
type TextBudget = { remaining: number };
export type VerifiedText = { index: number; length: number; box: number[] | null };

function spend(budget: TextBudget) {
  requirePsd(--budget.remaining >= 0, 'PSD text token budget exceeded.', 'limit');
}

function endPadding(r: Reader) {
  requirePsd(r.remaining <= 3 && r.bytesN(r.remaining).every(value => value === 0), 'Invalid PSD text block padding.');
}

function boundedString(r: Reader) {
  const count = r.u32();
  requirePsd(count <= maxString / 2, 'PSD text string exceeds the import limit.', 'limit');
  return utf16.decode(r.bytesN(count * 2)).replace(/\0$/, '');
}

function readId(r: Reader) {
  const length = r.u32() || 4;
  requirePsd(length <= 128, 'PSD descriptor identifier exceeds the import limit.', 'limit');
  const raw = r.bytesN(length);
  requirePsd(raw.every(byte => byte >= 32 && byte <= 126), 'Invalid PSD descriptor identifier.');
  const key = ascii.decode(raw);
  requirePsd(!unsafe.has(key), 'Unsafe PSD descriptor identifier.');
  return key;
}

function real(r: Reader, bytes: 4 | 8) {
  const b = r.bytesN(bytes), view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const value = bytes === 4 ? view.getFloat32(0) : view.getFloat64(0);
  requirePsd(Number.isFinite(value), 'Invalid PSD text coordinate.');
  return value;
}

type Descriptor = { kind: string; values: Map<string, { type: string; value: unknown }> };
function descriptor(r: Reader, budget: TextBudget, depth = 0): Descriptor {
  requirePsd(depth < maxDepth, 'PSD descriptor exceeds the nesting limit.', 'limit');
  requirePsd(boundedString(r) === '', 'Unknown named text descriptor.', 'unsupported');
  const kind = readId(r), count = r.u32();
  requirePsd(count <= budget.remaining, 'PSD descriptor item count exceeds the import limit.', 'limit');
  const values: Descriptor['values'] = new Map();
  for (let i = 0; i < count; i++) {
    spend(budget);
    const name = readId(r), type = r.sig();
    requirePsd(!values.has(name), 'Duplicate PSD text descriptor key.');
    let value: unknown;
    switch (type) {
      case 'Objc': value = descriptor(r, budget, depth + 1); break;
      case 'TEXT': value = boundedString(r); break;
      case 'enum': value = [readId(r), readId(r)].join('.'); break;
      case 'long': value = r.i32(); break;
      case 'doub': value = real(r, 8); break;
      case 'UntF': value = [r.sig(), real(r, 8)]; break;
      case 'tdta': {
        requirePsd(name === 'EngineData', 'Unsupported raw text descriptor data.', 'unsupported');
        const length = r.u32();
        requirePsd(length <= maxBlock, 'PSD EngineData exceeds the import limit.', 'limit');
        value = readTextSyntax(r.bytesN(length), budget, 'engine');
        break;
      }
      default: requirePsd(false, `Unsupported PSD text descriptor type ${type}.`, 'unsupported');
    }
    values.set(name, { type, value });
  }
  return { kind, values };
}

function dictionary(value: unknown): T2Dict {
  requirePsd(value && typeof value === 'object' && !Array.isArray(value), 'Invalid Photoshop text dictionary.');
  return value as T2Dict;
}

function list(value: unknown): T2[] {
  requirePsd(Array.isArray(value), 'Invalid Photoshop text array.');
  return value;
}

const characterFields = new Set(['Font', 'FontSize', 'FauxBold', 'FauxItalic', 'AutoLeading', 'Leading', 'HorizontalScale', 'VerticalScale',
  'Tracking', 'AutoKerning', 'BaselineShift', 'FontCaps', 'FontBaseline', 'Underline', 'Strikethrough', 'Ligatures', 'FillColor']);
const paragraphFields = new Set(['Justification', 'FirstLineIndent', 'StartIndent', 'EndIndent', 'SpaceBefore', 'SpaceAfter',
  'AutoHyphenate', 'HyphenatedWordSize', 'PreHyphen', 'PostHyphen', 'ConsecutiveHyphens', 'Zone', 'WordSpacing', 'LetterSpacing',
  'GlyphSpacing', 'AutoLeading', 'Hanging', 'EveryLineComposer']);
const ordinaryCharacterDefaults: T2Dict = { Kerning: 0, DLigatures: false, BaselineDirection: 2, Tsume: 0, StyleRunAlignment: 2,
  Language: 0, NoBreak: false, YUnderline: 1, HindiNumbers: false, Kashida: 1, StrokeFlag: false, FillFlag: true, FillFirst: true,
  StrokeColor: { Type: 1, Values: [1, 0, 0, 0] } };
const ordinaryParagraphDefaults: T2Dict = { Burasagari: false, KinsokuOrder: 0, Kinsoku: 0, MojiKumi: 1 };

function supportedFields(dict: T2Dict, modeled: Set<string>, defaults: T2Dict) {
  requirePsd(Object.entries(dict).every(([key, value]) => modeled.has(key) ||
    (Object.hasOwn(defaults, key) && JSON.stringify(defaults[key]) === JSON.stringify(value))),
  'Unsupported editable Photoshop text style.', 'unsupported');
}

function verifyCharacterStyle(style: T2Dict, fontCount: number) {
  supportedFields(style, characterFields, ordinaryCharacterDefaults);
  const font = style.Font;
  requirePsd(typeof font === 'number' && Number.isInteger(font) && font >= 0 && font < fontCount, 'Invalid Photoshop text style font index.');
  requirePsd(['FontCaps', 'FontBaseline'].every(key => style[key] === undefined || [0, 1, 2].includes(style[key] as number)),
    'Unsupported Photoshop text caps or baseline.', 'unsupported');
  if (style.FillColor !== undefined) {
    const fill = dictionary(style.FillColor), values = list(fill.Values);
    requirePsd(fill.Type === 1 && values.length === 4 && values[0] === 1 &&
      values.every(value => typeof value === 'number' && value >= 0 && value <= 1),
    'Unsupported Photoshop text fill.', 'unsupported');
  }
}

function verifyParagraphRun(value: T2) {
  const run = dictionary(value), style = dictionary(dictionary(run.ParagraphSheet).Properties);
  const { LeadingType, ...fields } = style;
  supportedFields(fields, paragraphFields, ordinaryParagraphDefaults);
  const adjustments = dictionary(run.Adjustments);
  requirePsd((LeadingType === undefined || LeadingType === 0 || LeadingType === 1) &&
    (style.Justification === undefined || [0, 1, 2, 3, 4, 5, 6].includes(style.Justification as number)) &&
    JSON.stringify(adjustments.Axis) === '[1,0,1]' && JSON.stringify(adjustments.XY) === '[0,0]',
  'Unsupported Photoshop paragraph layout.', 'unsupported');
}

/** Bounded grammar shared by EngineData and Txt2. The shipped mapper still owns interpretation. */
function readTextSyntax(data: Uint8Array, budget: TextBudget, dialect: 'engine' | 'txt2'): T2Dict {
  requirePsd(data.byteLength <= maxBlock, 'PSD text block exceeds the import limit.', 'limit');
  let p = 0, end = data.length;
  while (end && data[end - 1] === 0) end--;
  const skip = () => { while (p < end && whitespace(data[p])) p++; };
  const at = (first: number, next?: number) => data[p] === first && (next === undefined || data[p + 1] === next);
  const word = () => {
    const start = p;
    while (p < end && !whitespace(data[p]) && ![40, 41, 47, 60, 62, 91, 93].includes(data[p])) p++;
    requirePsd(p > start && p - start <= 128 && data.subarray(start, p).every(byte => byte >= 33 && byte <= 126), 'Invalid PSD text token.');
    return ascii.decode(data.subarray(start, p));
  };
  const string = () => {
    p++;
    const bytes: number[] = [];
    while (p < end && !at(41)) {
      let byte = data[p++];
      if (byte === 92) {
        requirePsd(p < end, 'Truncated PSD text escape.');
        byte = data[p++];
        requirePsd((byte === 40 || byte === 41 || byte === 92) ||
          (dialect === 'txt2' && [110, 114, 116].includes(byte)), 'Unsupported PSD text escape.', 'unsupported');
        if (dialect === 'txt2' && byte >= 110 && byte <= 116) byte = byte === 110 ? 10 : byte === 114 ? 13 : 9;
      }
      requirePsd(bytes.length < maxString, 'PSD text string exceeds the import limit.', 'limit');
      bytes.push(byte);
    }
    requirePsd(p++ < end, 'Truncated PSD text string.');
    if (!bytes.length) return '';
    if (bytes[0] === 254 && bytes[1] === 255) {
      requirePsd(bytes.length % 2 === 0, 'Truncated Photoshop UTF-16 text.');
      return utf16.decode(Uint8Array.from(bytes.slice(2)));
    }
    requirePsd(dialect === 'txt2', 'Photoshop EngineData string lacks UTF-16 marker.');
    return ascii.decode(Uint8Array.from(bytes));
  };
  const readObject = (depth: number, enclosed: boolean): T2Dict => {
    const result: T2Dict = Object.create(null);
    if (enclosed) p += 2;
    for (;;) {
      skip();
      if (enclosed && at(62, 62)) { p += 2; return result; }
      if (!enclosed && p === end) return result;
      requirePsd(p < end && at(47), 'Invalid Photoshop text dictionary entry.');
      spend(budget);
      p++;
      const key = word();
      requirePsd(!unsafe.has(key) && !Object.hasOwn(result, key) && (dialect !== 'txt2' || /^\d{1,4}$/.test(key)),
        'Duplicate or unsupported Photoshop text key.');
      result[key] = readValue(depth + 1);
    }
  };
  const readValue = (depth: number): T2 => {
    requirePsd(depth <= (dialect === 'txt2' ? maxTxt2Depth : maxDepth), 'PSD text exceeds the nesting limit.', 'limit');
    spend(budget);
    skip();
    requirePsd(p < end, 'Truncated PSD text value.');
    if (at(60, 60)) return readObject(depth, true);
    if (at(91)) {
      p++;
      const values: T2[] = [];
      skip();
      while (!at(93)) { values.push(readValue(depth + 1)); skip(); }
      p++;
      return values;
    }
    if (at(40)) return string();
    if (at(47)) {
      p++;
      const name = word();
      return name === 'nil' && dialect === 'engine' ? null : name;
    }
    const value = word();
    if (value === 'true' || value === 'false') return value === 'true';
    if (dialect === 'txt2' && value === 'nil') return null;
    requirePsd(/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) && Number.isFinite(Number(value)), 'Unsupported PSD text token.', 'unsupported');
    return Number(value);
  };
  skip();
  requirePsd(dialect === 'txt2' || at(60, 60), 'Photoshop EngineData root must be a dictionary.');
  const result = at(60, 60) ? readObject(0, true) : readObject(0, false);
  skip();
  requirePsd(p === end, 'PSD text has trailing data.');
  return result;
}

function engineSemantics(engine: T2Dict, descriptorText: string, antialias: unknown) {
  const dict = dictionary(engine.EngineDict), shape = dictionary(dictionary(dict.Rendered).Shapes);
  const shapes = list(shape.Children);
  requirePsd(shape.WritingDirection === 0 && shapes.length === 1, 'Only ordinary horizontal Photoshop text is supported.', 'unsupported');
  requirePsd(dict.UseFractionalGlyphWidths === true && typeof dict.AntiAlias === 'number' &&
    ['Annt.AnNo', 'Annt.AnCr', 'Annt.AnSt', 'Annt.AnSm', 'Annt.AnSh'][dict.AntiAlias] === antialias,
  'Inconsistent Photoshop text antialiasing or glyph widths.', 'unsupported');
  const grid = dictionary(dict.GridInfo);
  requirePsd(grid.GridIsOn === false && grid.AlignLineHeightToGridFlags === false, 'Photoshop text grid layout is unsupported.', 'unsupported');
  const item = dictionary(shapes[0]);
  const photoshop = dictionary(dictionary(item.Cookie).Photoshop);
  requirePsd((item.ShapeType === 0 || item.ShapeType === 1) && photoshop.ShapeType === item.ShapeType &&
    item.Procession === 0 && !Object.hasOwn(photoshop, 'Path') && !Object.hasOwn(engine, 'TextFrameSet'),
    'Photoshop path text or other text shapes are unsupported.', 'unsupported');
  let box: number[] | null = null;
  if (item.ShapeType === 1) {
    const bounds = list(photoshop.BoxBounds);
    requirePsd(bounds.length === 4 && bounds.every(value => typeof value === 'number') &&
      Number(bounds[0]) < Number(bounds[2]) && Number(bounds[1]) < Number(bounds[3]), 'Invalid Photoshop paragraph text box.');
    box = bounds as number[];
  } else requirePsd(photoshop.BoxBounds === undefined, 'A Photoshop point-text layer contains a paragraph text box.');
  const text = dictionary(dict.Editor).Text;
  const normalize = (v: string) => v.replace(/\r/g, '\n').replace(/\n$/, '');
  requirePsd(typeof text === 'string' && normalize(text) === normalize(descriptorText) && descriptorText.length > 0,
    'Text descriptor and EngineData disagree.');
  const resources = dictionary(engine.ResourceDict), fonts = list(resources.FontSet);
  requirePsd(fonts.length > 0 && fonts.length <= 256 && fonts.every(f => {
    const font = dictionary(f), name = font.Name;
    return typeof name === 'string' && name.length > 0 && name.length <= 256 && font.Synthetic === 0;
  }), 'Invalid Photoshop text font set.');
  for (const key of ['ParagraphRun', 'StyleRun']) {
    const run = dictionary(dict[key]), lengths = list(run.RunLengthArray), values = list(run.RunArray);
    requirePsd(lengths.length > 0 && lengths.length === values.length && lengths.every(n => typeof n === 'number' && Number.isInteger(n) && n > 0) &&
      lengths.reduce<number>((sum, value) => sum + Number(value), 0) === text.length, 'Invalid Photoshop text run lengths.');
    if (key === 'StyleRun') for (const v of values) verifyCharacterStyle(dictionary(dictionary(dictionary(v).StyleSheet).StyleSheetData), fonts.length);
    else for (const v of values) verifyParagraphRun(v);
  }
  return { box, length: text.length };
}

function exactKeys(d: Descriptor, allowed: Record<string, string>, required: string[]) {
  requirePsd(required.every(key => d.values.has(key)) && [...d.values].every(([key, item]) => allowed[key] === item.type),
    'Unknown or missing PSD text descriptor field.', 'unsupported');
}

function rectangle(d: Descriptor, allowedKind: string) {
  requirePsd(d.kind === allowedKind, 'Unknown Photoshop text rectangle class.', 'unsupported');
  exactKeys(d, { 'Left': 'UntF', 'Top ': 'UntF', 'Rght': 'UntF', 'Btom': 'UntF' }, ['Left', 'Top ', 'Rght', 'Btom']);
  requirePsd([...d.values.values()].every(({ value }) => Array.isArray(value) && ['#Pnt', '#Pxl'].includes(value[0]) &&
    Math.abs(value[1]) <= 1e7), 'Unsupported Photoshop text bounds units.', 'unsupported');
}

export function readTySh(bytes: Uint8Array, budget: TextBudget) {
  requirePsd(bytes.length <= maxBlock, 'PSD text descriptor exceeds the import limit.', 'limit');
  const r = new Reader(bytes);
  requirePsd(r.u16() === 1, 'Unsupported Photoshop text descriptor revision.', 'unsupported');
  for (let i = 0; i < 6; i++) requirePsd(Math.abs(real(r, 8)) <= 1e7, 'Invalid Photoshop text transform.');
  requirePsd(r.u16() === 50 && r.u32() === 16, 'Unsupported Photoshop text descriptor revision.', 'unsupported');
  const text = descriptor(r, budget), value = (key: string) => text.values.get(key)?.value;
  requirePsd(text.kind === 'TxLr', 'Unknown Photoshop text class.', 'unsupported');
  exactKeys(text, { 'Txt ': 'TEXT', textGridding: 'enum', Ornt: 'enum', AntA: 'enum', TxMg: 'enum',
    bounds: 'Objc', boundingBox: 'Objc', TextIndex: 'long', EngineData: 'tdta' },
  ['Txt ', 'textGridding', 'Ornt', 'AntA', 'TextIndex', 'EngineData']);
  requirePsd(value('textGridding') === 'textGridding.None' && value('Ornt') === 'Ornt.Hrzn' &&
    ['Annt.AnNo', 'Annt.AnSh', 'Annt.AnCr', 'Annt.AnSt', 'Annt.AnSm'].includes(String(value('AntA'))) &&
    (value('TxMg') === undefined || value('TxMg') === 'TxMg.TxNM'), 'Unsupported Photoshop text orientation or antialiasing.', 'unsupported');
  for (const key of ['bounds', 'boundingBox']) if (value(key)) rectangle(value(key) as Descriptor, key);
  const { box, length } = engineSemantics(value('EngineData') as T2Dict, value('Txt ') as string, value('AntA'));
  const index = Number(value('TextIndex'));
  requirePsd(index >= 0 && index < 16, 'Invalid Photoshop text index.');
  requirePsd(r.u16() === 1 && r.u32() === 16, 'Unsupported Photoshop text warp revision.', 'unsupported');
  const warp = descriptor(r, budget), warpValue = (key: string) => warp.values.get(key)?.value;
  requirePsd(warp.kind === 'warp', 'Unknown Photoshop text warp class.', 'unsupported');
  exactKeys(warp, { warpStyle: 'enum', warpValue: 'doub', warpPerspective: 'doub', warpPerspectiveOther: 'doub',
    warpRotate: 'enum', bounds: 'Objc', uOrder: 'long', vOrder: 'long' }, ['warpStyle', 'warpValue', 'warpPerspective', 'warpPerspectiveOther', 'warpRotate']);
  requirePsd(warpValue('warpStyle') === 'warpStyle.warpNone' && warpValue('warpRotate') === 'Ornt.Hrzn' &&
    ['warpValue', 'warpPerspective', 'warpPerspectiveOther', 'uOrder', 'vOrder'].every(key => (warpValue(key) ?? 0) === 0),
    'Warped Photoshop text is unsupported.', 'unsupported');
  if (warpValue('bounds')) rectangle(warpValue('bounds') as Descriptor, 'Rctn');
  const legacyOffset = r.offset;
  const fields = [r.u32(), r.u32(), r.u32(), r.u32()];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isWpPointSentinel = fields.every(field => field === 0xfff7ffff);
  requirePsd(isWpPointSentinel ? box === null :
    fields.every((_, index) => Number.isFinite(view.getFloat32(legacyOffset + index * 4))), 'Invalid Photoshop text bounds.');
  endPadding(r);
  if (!isWpPointSentinel) return { text: { index, length, box }, data: bytes };
  // WebPainter's legacy point-text writer marks the unused box with four identical NaNs.
  const data = bytes.slice();
  data.fill(0, legacyOffset, legacyOffset + 16);
  return { text: { index, length, box }, data };
}

function verifyTextFrame(frame: T2, box: number[] | null) {
  const shape = dictionary(dictionary(frame)['0']);
  const data = dictionary(shape['2']), range = list(data['6']);
  const sentinel = box ? -2 : -1;
  requirePsd((data['0'] ?? 0) === (box ? 1 : 0) && (data['1'] ?? 0) === 0 &&
    range.length === 2 && range.every(value => value === sentinel), 'Photoshop type on a path is unsupported.', 'unsupported');
  const pathData = dictionary(data['11']);
  requirePsd(Object.entries(pathData).every(([key, value]) => ((key === '4' || key === '18') && value === sentinel) ||
    (key === '22' && value === 0.025)), 'Unsupported Photoshop text frame effects.', 'unsupported');
  if (box) {
    const corners = list(dictionary(shape['1'])['0']);
    requirePsd(corners.length === 32 && corners.every((value, index) => value === box[index % 2] || value === box[index % 2 + 2]),
      'Unsupported Photoshop paragraph frame geometry.', 'unsupported');
  } else requirePsd(shape['1'] === undefined, 'Photoshop point text has independent path geometry.', 'unsupported');
}

export function verifyTxt2(bytes: Uint8Array, expected: VerifiedText[], budget: TextBudget) {
  const root = readTextSyntax(bytes, budget, 'txt2');
  const model = dictionary(root['1']), objects = list(model['1']);
  requirePsd(objects.length === expected.length && expected.every(text => text.index < objects.length), 'Photoshop text object indices disagree.');
  const frames = list(dictionary(dictionary(root['0'])['8'])['0']);
  const seen = new Set<number>();
  requirePsd(frames.length === expected.length, 'Photoshop text frame count disagrees.');
  const parsed = txt2Texts(root);
  requirePsd(parsed.length === expected.length, 'Photoshop Txt2 styles cannot be read without a fallback.');
  for (const { index, length, box } of expected) {
    const refs = list(dictionary(dictionary(objects[index])['1'])['0']);
    const frameIndex = dictionary(refs[0])['0'];
    requirePsd(refs.length === 1 && typeof frameIndex === 'number' && Number.isInteger(frameIndex) &&
      frameIndex >= 0 && frameIndex < frames.length && !seen.has(frameIndex), 'Invalid Photoshop text frame reference.');
    seen.add(frameIndex);
    verifyTextFrame(frames[frameIndex], box);
    const text = parsed[index];
    for (const runs of [text.paragraphRuns, text.styleRuns]) {
      requirePsd(runs.length > 0 && runs.every(run => Number.isSafeInteger(run.length) && run.length > 0 && run.length <= length) &&
        runs.reduce((sum, run) => sum + run.length, 0) === length, 'Photoshop Txt2 text runs do not match EngineData.');
    }
    requirePsd(text.styleRuns.every(({ style }) => style['11'] === undefined || [0, 1, 2].includes(style['11'] as number)),
      'Unsupported Photoshop kerning mode.', 'unsupported');
  }
  return parsed;
}
