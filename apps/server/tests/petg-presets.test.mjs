import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { slicingRoutes } from '../dist/routes/slicing.js';
import { enqueueSlice } from '../dist/services/slicing.js';
import { resolvedScenarioPreset } from '../dist/services/scenario-presets.js';
import builtins from '../src/builtin-profiles.json' with { type: 'json' };

const petg = builtins.filaments.find(p => p.id === 'GFG03').name;
const pla = builtins.filaments.find(p => p.type === 'PLA').name;
const catalog = {
  filaments: () => [...builtins.filaments, { name:'Dedicated support', type:'PVA', isSupport:true }],
  flatConfig: (_, name) => builtins.processConfigs[name],
};

test('preview switches between PETG and PLA; fallback preview agrees with the live catalog', async () => {
  for (const activeCatalog of [catalog, null]) {
    const routes = slicingRoutes({catalog:activeCatalog});
    const get = async (name, extra='') => (await routes.request(`/presets?filament=${encodeURIComponent(name)}${extra}`)).json();
    const tuned = await get(petg);
    assert.equal(tuned.presets.length, 5);
    assert.match(tuned.materialNote, /PETG/);
    for (const p of tuned.presets) {
      assert.equal(p.overrides.ironing_type, 'no ironing');
      assert.equal(p.overrides.top_surface_speed, 50);
    }
    const fine = tuned.presets.find(p => p.id === 'miniature');
    assert.equal(fine.overrides.top_shell_layers, 13);
    const changed = await get(petg, '&layer_height=0.16');
    assert.equal(changed.presets.find(p => p.id === 'visual').overrides.top_shell_layers, 7);
    const other = await get(pla);
    assert.equal(other.materialNote, undefined);
    assert.equal(other.presets.find(p => p.id === 'visual').overrides.ironing_type, 'top');
    assert.equal((await get('Unknown PETG')).materialNote, undefined);
  }
});

test('web and MCP share defaults, with explicit overrides taking precedence and raw process requests preserved', (t) => {
  const dir=mkdtempSync(join(tmpdir(),'petg-presets-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'model.stl');writeFileSync(path,'solid model\nendsolid model');
  const captured=[];
  const ctx = { catalog, db:{getModel: () => ({ext:'.stl',path,meta:null})},
    jobs:{enqueue(req){captured.push(req);return req;}} };
  for (const source of ['web','mcp']) {
    for (const presetId of ['draft','standard','visual','strength','miniature']) {
      const req={modelId:'model',presetId,filaments:[petg],overrides:{filament_colour:'#FFFFFF'}};
      const result=enqueueSlice(ctx,req,source);
      const preview=resolvedScenarioPreset(catalog,presetId,{filaments:[petg]});
      assert.deepEqual(result.overrides,{...preview.overrides,...req.overrides});
      assert.equal(result.machine,'Bambu Lab P1S 0.4 nozzle');
    }
  }
  const manual = enqueueSlice(ctx,{modelId:'model',presetId:'visual',filaments:[petg],
    overrides:{layer_height:0.16,ironing_type:'top',outer_wall_speed:35,top_shell_layers:0,wall_loops:2,sparse_infill_density:'0%'}},'web');
  assert.equal(manual.overrides.ironing_type,'top');
  assert.equal(manual.overrides.outer_wall_speed,35);
  assert.equal(manual.overrides.top_shell_layers,0);
  assert.equal(manual.overrides.top_shell_thickness,0);
  assert.equal(manual.overrides.wall_loops,2);
  assert.equal(manual.overrides.sparse_infill_density,'0%');
  const thickness = enqueueSlice(ctx,{modelId:'model',presetId:'visual',filaments:[petg],overrides:{top_shell_layers:2,top_shell_thickness:0.4}},'mcp');
  assert.equal(thickness.overrides.top_shell_thickness,0.4);
  const raw=enqueueSlice(ctx,{modelId:'model',process:'custom',filaments:[petg],overrides:{ironing_type:'top'}},'mcp');
  assert.deepEqual(raw.overrides,{ironing_type:'top'});
  assert.equal(resolvedScenarioPreset(catalog,'visual',{filaments:[petg,pla]}).materialTuning,undefined);
  assert.equal(resolvedScenarioPreset(catalog,'visual',{filaments:[petg,'Dedicated support']}).materialTuning,'PETG');
});
