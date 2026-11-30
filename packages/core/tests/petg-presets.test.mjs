import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCENARIO_PRESETS, tunePetgPreset } from '../dist/presets.js';

const config = { layer_height: '0.2', top_shell_layers: '5', top_shell_thickness: '0.8',
  wall_loops: '2', sparse_infill_density: '15%', outer_wall_speed: ['200', '200'],
  top_surface_speed: ['200', '200'], bridge_speed: ['50', '50'] };

test('all PETG scenarios gain surface defaults without changing layer height, heat, support enablement or adhesion', () => {
  const before = structuredClone(SCENARIO_PRESETS);
  for (const preset of SCENARIO_PRESETS) {
    for (const type of ['PETG', 'petg', 'PETG-CF', 'PETG-GF']) {
      const tuned = tunePetgPreset(preset, [type], config);
      assert.equal(tuned.materialTuning, 'PETG');
      assert.equal(tuned.process, preset.process);
      assert.equal(tuned.overrides.layer_height, undefined);
      assert.equal(tuned.overrides.ironing_type, 'no ironing');
      assert.equal(tuned.overrides.seam_position, 'aligned');
      assert.equal(tuned.overrides.top_surface_speed, 50);
      assert.equal(tuned.overrides.outer_wall_speed, 50);
      assert.ok(tuned.overrides.wall_loops >= 3);
      assert.ok(tuned.overrides.top_shell_thickness >= 1);
      for (const key of ['nozzle_temperature', 'filament_flow_ratio', 'fan_max_speed', 'enable_support', 'brim_type']) {
        assert.equal(tuned.overrides[key], undefined);
      }
    }
  }
  assert.deepEqual(SCENARIO_PRESETS, before);
  const strong = tunePetgPreset(SCENARIO_PRESETS.find(p => p.id === 'strength'), ['PETG'], config);
  assert.equal(strong.overrides.wall_loops, 4);
  assert.equal(strong.overrides.sparse_infill_density, '30%');
});

test('top shells follow actual layer height; slower or stronger source settings are preserved', () => {
  const preset = SCENARIO_PRESETS.find(p => p.id === 'standard');
  for (const [height, count] of [[0.08,13],[0.12,9],[0.16,7],[0.2,5],[0.28,4]]) {
    assert.equal(tunePetgPreset(preset, ['PETG'], { ...config, top_shell_layers: 0 }, height).overrides.top_shell_layers, count);
  }
  const tuned = tunePetgPreset(preset, ['PETG'], { ...config, outer_wall_speed: ['30'], bridge_speed: 15,
    top_shell_thickness: 1.6, wall_loops: 6, sparse_infill_density: '40%' });
  assert.equal(tuned.overrides.outer_wall_speed, 30);
  assert.equal(tuned.overrides.bridge_speed, 15);
  assert.equal(tuned.overrides.top_shell_thickness, 1.6);
  assert.equal(tuned.overrides.wall_loops, 6);
  assert.equal(tuned.overrides.sparse_infill_density, '40%');
});

test('PLA, unknown, and mixed model materials retain their original scenarios', () => {
  for (const types of [[], [''], ['PLA'], ['PET'], ['PETG-UNKNOWN'], ['PETG','PLA'], ['PETG','']]) {
    for (const preset of SCENARIO_PRESETS) assert.equal(tunePetgPreset(preset, types, config), preset);
  }
});
