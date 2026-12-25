const {test}=require('node:test');
const assert=require('node:assert/strict');
const {environmentCommand}=require('../dsh-shell/environment-command.cjs');
test('explicit worker cap reaches WSL without shell interpolation and leaves native argv intact',()=>{
  const previous=process.env.EDA_BUILD_JOBS;
  try {
    process.env.EDA_BUILD_JOBS='2';
    assert.deepEqual(environmentCommand(['python3','a b;echo x'],'Ubuntu','win32').args,
      ['-d','Ubuntu','--exec','env','EDA_BUILD_JOBS=2','OMP_NUM_THREADS=2','python3','a b;echo x']);
    assert.deepEqual(environmentCommand(['python3','a b'],'Ubuntu','linux'),{executable:'python3',args:['a b']});
    for(const cap of ['0','9','2;echo x','']){process.env.EDA_BUILD_JOBS=cap;assert.throws(()=>environmentCommand(['python3'],'Ubuntu','win32'),/EDA_BUILD_JOBS/);}
    delete process.env.EDA_BUILD_JOBS;
    assert.deepEqual(environmentCommand(['python3'],'Ubuntu','win32').args,['-d','Ubuntu','--exec','python3']);
  } finally {if(previous===undefined)delete process.env.EDA_BUILD_JOBS;else process.env.EDA_BUILD_JOBS=previous;}
});
