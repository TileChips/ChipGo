import {SessionDataService, ArraySessionData} from '@deepseek-ai/dsh-session-data';
export {executeTool} from '../../plugins/dsh/agent/src/harness-runtime.mjs';
export class FixtureData extends SessionDataService {
  async createData(header) {
    return new ArraySessionData({header, events: [], inheritedEventCount: 0}, this);
  }
}
