const {test}=require('node:test');
const assert=require('node:assert/strict');
const {environmentCommand}=require('../../runner/environment-command.cjs');
test('explicit worker cap reaches Docker without shell interpolation and leaves native argv intact',()=>{
  const env={CHIPGO_DOCKER_CLI:'D:'+'/docker.exe',CHIPGO_EDA_PLATFORM:'linux/amd64',CHIPGO_EDA_IMAGE:'sha256:'+'a'.repeat(64),EDA_WORKSPACE:'D:'+'/ChipGO'};
  const args=cap=>environmentCommand(['python3','a b;echo x'],null,'win32',{...env,EDA_BUILD_JOBS:cap}).args;
  assert.deepEqual(args('2').slice(-7),['-e','EDA_BUILD_JOBS=2','-e','OMP_NUM_THREADS=2',env.CHIPGO_EDA_IMAGE,'python3','a b;echo x']);
  assert.deepEqual(environmentCommand(['python3','a b'],null,'linux',{}),{executable:'python3',args:['a b']});
  for(const cap of ['0','9','2;echo x',''])assert.throws(()=>args(cap),/EDA_BUILD_JOBS/);
  assert.ok(!args().some(arg=>arg.startsWith('EDA_BUILD_JOBS=')));
});
