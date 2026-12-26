import flow from '../../../../engine/chipgo_engine/flow-stages.json' with {type:'json'};
import {lz} from './i18n.js';

const definitions = {
  synthesis:['SYN','逻辑综合','Logic synthesis'],
  floorplan:['FP','平面规划','Floorplan'],
  placement:['PL','布局','Placement'],
  cts:['CTS','时钟树综合','Clock tree synthesis'],
  route:['RTE','布线','Routing'],
  extracted_sta:['STA','寄生提取后静态时序分析','Post-extraction static timing analysis'],
  signoff:['SGN','签核','Signoff'],
};

export const flowStages = flow.stages.map(key => {
  const [short,zh,en]=definitions[key];
  return {key,short,get label(){return lz(zh,en);}};
});
export const flowStage = key => flowStages.find(stage=>stage.key===key);
