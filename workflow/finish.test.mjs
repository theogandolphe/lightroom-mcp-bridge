import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateFinish,verifyLayers} from './finish.mjs';
const spec={copy:123,sha256:'abc',revision:'test',light:[['Eye',.3,.4,.05,.02,12,35]],spots:[['Sky',.5,.12,.02,.03]]};
test('bind a finish to a specific export and limit repair size',()=>{
  const check=plan=>validateFinish(plan,{copy:123,hash:'abc'});
  check(spec);
  for(const bad of [{copy:124},{sha256:'def'},{revision:'../test'},{spots:[['Sky',.99,.1,.05,.05]]},
    {spots:[['Sky',.1,.1,.2,.2]]},{light:[['Sky',.1,.2,.2,.2,11,20]]}])
    assert.throws(()=>check({...spec,...bad}));
});
test('require visible repair pixels, luminosity curves and the background',()=>{
  const bg={depth:0,visible:true,isBackground:true};
  const eye={depth:1,name:'dodge Eye',visible:true,kind:'curves',blendMode:'luminosity'};
  const sky={depth:1,name:'remove Sky',visible:true,kind:'pixel'};
  verifyLayers([bg,eye,sky],spec);
  for(const layers of [[eye,sky],[bg,eye],[bg,eye,{...sky,visible:false}],[bg,sky,{...eye,blendMode:'normal'}]])
    assert.throws(()=>verifyLayers(layers,spec));
});
