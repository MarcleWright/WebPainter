"""Run the A1 deferred-raster probe against the checked-out WebPainter renderer."""

import json
from pathlib import Path

from playwright.sync_api import sync_playwright


URL = 'http://127.0.0.1:12672/tests/browser/deferred-raster.html'


def invoke(page, method, *args):
    return page.evaluate('([method, args]) => deferredRasterProbe[method](...args)', [method, list(args)])


def opened(page):
    index = invoke(page, 'open')
    page.locator('canvas.overlay').wait_for()
    return index


def expect_state(page, index, **expected):
    page.wait_for_function(
        '''async ([i, wanted]) => {
            const s = await deferredRasterProbe.state(i);
            return Object.entries(wanted).every(([k, v]) => s[k] === v);
        }''',
        arg=[index, expected],
    )
    return invoke(page, 'state', index)


def eye(page):
    page.get_by_role('treeitem').filter(has_text='Deferred original pixels').locator('.eye').click()


def dock(page, panel):
    page.locator('.flexlayout__tab_button').get_by_text(panel, exact=True).click()


def read_started(page, index, count):
    page.wait_for_function(
        '([i, count]) => deferredRasterProbe.reads(i).length === count', arg=[index, count]
    )


def first_brush(page, index):
    overlay = page.locator('canvas.overlay')
    box = overlay.bounding_box()
    assert box
    points = [invoke(page, 'point', index, x, 125) for x in (120, 160, 190)]
    assert all(0 < p['x'] < box['width'] and 0 < p['y'] < box['height'] for p in points), points
    page.mouse.move(box['x'] + points[0]['x'], box['y'] + points[0]['y'])
    page.mouse.down()
    for point in points[1:]:
        page.mouse.move(box['x'] + point['x'], box['y'] + point['y'], steps=10)
    page.mouse.up()


def main():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel='chrome', headless=True)
        page = browser.new_page(viewport={'width': 1440, 'height': 1000})
        page.goto(URL)
        page.wait_for_function('Boolean(window.deferredRasterProbe)')
        index = opened(page)
        initial = expect_state(page, index, pending=True, hiddenTiles=0, inkTiles=0, dirty=False)
        assert invoke(page, 'selectHidden', index) is False
        assert invoke(page, 'canCapture', index) is False
        dock(page, 'History')
        snapshot = page.get_by_role('button', name='Create new snapshot')
        snapshot.wait_for()
        assert snapshot.is_disabled()
        assert invoke(page, 'tryNamedSnapshot', index) is False
        expect_state(page, index, namedSnapshots=0)
        dock(page, 'Layers')
        live_row = page.get_by_role('treeitem').filter(has_text='Live paint layer')
        live_row.get_by_text('Live paint layer', exact=True).click()
        page.get_by_role('treeitem').get_by_text('Deferred original pixels', exact=True).click(modifiers=['Shift'])
        expect_state(page, index, activeLayerId=initial['inkLayerId'], selectedLayers=1, pendingLayerSelected=False)
        page.get_by_role('treeitem').get_by_text('Other visible layer', exact=True).click(modifiers=['Shift'])
        expect_state(page, index, selectedLayers=2, pendingLayerSelected=False)
        live_row.get_by_text('Live paint layer', exact=True).click()
        first_brush(page, index)
        brush = expect_state(page, index, pending=True, dirty=True)
        assert brush['inkTiles'] > 0 and brush['inkSha'] != initial['inkSha'], brush
        assert brush['history'] != initial['history'] and brush['hiddenTiles'] == 0, brush

        # Prefetch is not an edit and does not reset the active document or history.
        page.evaluate('i => { window.prefetch = deferredRasterProbe.prefetch(i); }', index)
        read_started(page, index, 1)
        invoke(page, 'settle', index, 0, 'ok')
        assert page.evaluate('window.prefetch') is True
        hydrated = expect_state(page, index, pending=False, visible=False, hiddenTiles=1,
                                inkSha=brush['inkSha'], history=brush['history'])
        assert hydrated['hiddenSha'] == hydrated['sourceSha'] and hydrated['compositeSha'] == brush['compositeSha']
        assert invoke(page, 'canCapture', index) is True
        dock(page, 'History')
        snapshot.wait_for()
        snapshot.click()
        expect_state(page, index, namedSnapshots=1, history=brush['history'], hiddenSha=hydrated['sourceSha'])
        dock(page, 'Layers')
        eye(page)
        shown = expect_state(page, index, visible=True, hiddenSha=hydrated['sourceSha'], inkSha=brush['inkSha'])
        assert shown['active'] and shown['sameDoc'] and shown['sameLayer']
        assert shown['compositeSha'] != brush['compositeSha']
        assert shown['compositeMatch'], shown
        assert invoke(page, 'undo', index) is True
        expect_state(page, index, visible=False, history=brush['history'], hiddenSha=shown['hiddenSha'])
        assert invoke(page, 'undo', index) is True
        expect_state(page, index, history=initial['history'], inkSha=initial['inkSha'], hiddenSha=shown['hiddenSha'])
        assert invoke(page, 'redo', index) is True
        expect_state(page, index, history=brush['history'], inkSha=brush['inkSha'])
        assert invoke(page, 'redo', index) is True
        expect_state(page, index, visible=True, compositeSha=shown['compositeSha'], history=shown['history'])
        invoke(page, 'remove', index)

        on_demand = opened(page)
        start = invoke(page, 'state', on_demand)
        eye(page)
        read_started(page, on_demand, 1)
        assert invoke(page, 'state', on_demand)['history'] == start['history']
        invoke(page, 'settle', on_demand, 0, 'failed')
        expect_state(page, on_demand, pending=True, visible=False, hiddenTiles=0, history=start['history'])
        eye(page)
        read_started(page, on_demand, 2)
        invoke(page, 'settle', on_demand, 1, 'wrong')
        expect_state(page, on_demand, pending=True, visible=False, hiddenTiles=0, history=start['history'])
        eye(page)
        read_started(page, on_demand, 3)
        invoke(page, 'settle', on_demand, 2, 'ok')
        retry = expect_state(page, on_demand, pending=False, visible=True, hiddenSha=start['sourceSha'])
        assert retry['sameLayer'] and retry['sameDoc']
        invoke(page, 'remove', on_demand)

        stale = opened(page)
        page.evaluate('i => { window.stale = deferredRasterProbe.prefetch(i); }', stale)
        read_started(page, stale, 1)
        next_index = opened(page)
        assert invoke(page, 'reads', stale) == [{'aborted': True}]
        invoke(page, 'active', stale)
        invoke(page, 'settle', stale, 0, 'ok')
        assert page.evaluate('window.stale') is False
        stale_state = expect_state(page, stale, pending=True, visible=False, hiddenTiles=0, active=True)
        page.evaluate('i => { window.late = deferredRasterProbe.prefetch(i); }', stale)
        read_started(page, stale, 2)
        invoke(page, 'remove', stale)
        invoke(page, 'settle', stale, 1, 'ok')
        assert page.evaluate('window.late') is False
        replacement = expect_state(page, next_index, pending=True, visible=False, hiddenTiles=0, active=True)
        assert replacement['sessionId'] != stale_state['sessionId']
        evidence = {
            'chrome': browser.version, 'initial': initial, 'brush': brush, 'hydrated': hydrated,
            'revealed': shown, 'successfulRetry': retry, 'switchRejected': stale_state,
            'closeRejected': invoke(page, 'state', stale), 'replacement': replacement,
            'undoRedoPreservedHydration': True, 'failedAndWrongRevisionPreservedPlaceholder': True,
            'pendingCheckpointBlocked': True,
            'pendingNamedSnapshotBlocked': True, 'pendingShiftSelectionBlocked': True,
        }
        result = Path('doc/material/deferred-raster-a1.json')
        result.write_text(json.dumps(evidence, indent=2) + '\n', encoding='utf-8')
        print(result.resolve())
        browser.close()


if __name__ == '__main__':
    main()
