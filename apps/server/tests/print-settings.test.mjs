import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../dist/db.js";
import { printerRoutes } from "../dist/routes/printer.js";
import { slicingRoutes } from "../dist/routes/slicing.js";

test("built-in plates, scenarios, filament and fine-tuning profiles work without a slicer", async () => {
  const routes = slicingRoutes({ catalog: null });
  const presets = await (await routes.request('/presets')).json();
  assert.equal(presets.bedTypes[0].id, 'textured_plate');
  assert.equal(presets.bedTypes.length, 5);
  assert.equal(presets.presets.length, 5);
  assert.equal(presets.slicerAvailable, false);
  const filaments = await (await routes.request('/profiles/filaments?machine=Bambu%20Lab%20P1S%200.4%20nozzle')).json();
  assert.ok(filaments.some(f => f.type === 'PLA'));
  const process = await (await routes.request('/profiles/config?category=process&name=0.20mm%20Standard%20%40BBL%20X1C')).json();
  assert.equal(Number(process.layer_height), 0.2);
  assert.equal((await routes.request('/slices', {method: 'POST'})).status, 503);
});

test("last parameters persist by printer, merge patches, and reject invalid choices", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bambu-settings-'));
  try {
    const manager = { get(id) {
      if (!['p1s', 'second', 'default'].includes(id)) throw Object.assign(new Error('not found'), {status:404});
      return {config: {id: id === 'default' ? 'p1s' : id}};
    }};
    const routes = printerRoutes({ printers: manager, db: new Db(dir) });
    const get = async (id = 'p1s') => (await routes.request(`/${id}/print-settings`)).json();
    const post = (patch) => routes.request('/p1s/print-settings', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(patch)});
    assert.equal((await get()).bedType, 'textured_plate');
    assert.equal((await post({bedType:'hot_plate',presetId:'strength',overrides:{wall_loops:4,sparse_infill_density:'30%'},trayGlobal:2})).status,200);
    assert.equal((await post({bedType:'cool_plate'})).status,200);
    assert.equal((await get()).presetId,'strength');
    assert.equal((await get('default')).trayGlobal,2);
    assert.equal((await get('second')).bedType,'textured_plate');
    const reloaded = printerRoutes({ printers: manager, db: new Db(dir) });
    const saved = await (await reloaded.request('/p1s/print-settings')).json();
    assert.equal(saved.bedType,'cool_plate');
    assert.equal(saved.overrides.wall_loops,4);
    for (const patch of [{bedType:'wrong'}, {presetId:'wrong'}, {overrides:{wall_loops:999}}, {overrides:{unknown:1}}, {trayGlobal:-1}]) {
      assert.equal((await post(patch)).status,400);
    }
    assert.deepEqual(await get(),saved);
    assert.equal((await post({overrides:{}})).status,200);
    assert.deepEqual((await get()).overrides,{});
    assert.equal((await routes.request('/missing/print-settings')).status,404);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
