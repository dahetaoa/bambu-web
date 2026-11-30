import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../dist/db.js';
import { modelRoutes } from '../dist/routes/models.js';
import { slicingRoutes } from '../dist/routes/slicing.js';
import { modelUnit } from '../dist/model-units.js';

test('model units have exact factors and respect formats with their own units', () => {
  for (const [id, factor] of Object.entries({mm:1,cm:10,m:1000,in:25.4,ft:304.8,um:0.001})) {
    assert.equal(modelUnit('.stl',{importUnit:id}).mmPerUnit,factor);
    assert.equal(modelUnit('.obj',{importUnit:id}).mmPerUnit,factor);
  }
  assert.equal(modelUnit('.stl',null).id,'mm');
  assert.equal(modelUnit('.stl',{importUnit:'invalid'}).id,'mm');
  for (const ext of ['.3mf','.amf','.gltf','.glb','.fbx']) assert.equal(modelUnit(ext,{importUnit:'in'}),null);
});

test('unit changes persist by model, preserve originals, and reach the slice request exactly once', async () => {
  const dir=mkdtempSync(join(tmpdir(),'bambu-units-'));
  try {
    const db=new Db(dir);const path=join(dir,'unit.stl');writeFileSync(path,'solid unit\nendsolid unit');
    const make=(ext)=>db.insertModel({name:'unit',filename:'unit'+ext,ext,size:24,sha256:'test'+ext,path,meta:JSON.stringify({custom:'preserved'})});
    const stl=make('.stl'),obj=make('.obj'),project=make('.3mf');
    const routes=modelRoutes({db,cfg:{dataDir:dir}});
    const set=(id,unit)=>routes.request(`/${id}/unit`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({unit})});
    assert.equal((await set(stl.id,'in')).status,200);
    assert.equal((await set(stl.id,'cm')).status,200);
    const persisted=JSON.parse(new Db(dir).getModel(stl.id).meta);
    assert.equal(persisted.importUnit,'cm');assert.equal(persisted.custom,'preserved');
    assert.equal((await (await routes.request('/'+obj.id)).json()).importUnit.id,'mm');
    assert.equal((await set(stl.id,'invalid')).status,400);
    assert.equal((await set(project.id,'in')).status,400);
    assert.equal((await set('missing','cm')).status,404);
    assert.equal(readFileSync(path,'utf8'),'solid unit\nendsolid unit');
    const captured=[];
    const jobs={enqueue(req){captured.push(req);return db.insertSlice({model_id:req.modelId,printer_id:null,preset_id:'standard',settings:JSON.stringify(req),output_path:null,status:'queued',error:null,info:null,log:null});}};
    const slices=slicingRoutes({db,jobs,catalog:{}});
    const slice=(scale)=>slices.request('/slices',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({modelId:stl.id,filaments:['Generic PLA'],scale})});
    assert.equal((await slice()).status,202);assert.equal(captured[0].scale,10);assert.equal(captured[0].importUnit,'cm');
    assert.equal((await slice(2)).status,202);assert.equal(captured[1].scale,20);
    const stale=await slices.request('/slices',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({modelId:stl.id,filaments:['Generic PLA'],importUnit:'in'})});
    assert.equal(stale.status,409);assert.equal(captured.length,2);
    assert.equal((await set(stl.id,'mm')).status,200);await slice();assert.equal(captured[2].scale,1);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
