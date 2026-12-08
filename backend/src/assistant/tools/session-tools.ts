// backend/src/assistant/tools/session-tools.ts
import type { ReadTool } from './types.js';

export const newTopicTool: ReadTool = {
  kind: 'READ',
  name: 'encerrar_assunto',
  description: 'Use quando o usuário disser que quer começar um assunto novo. O histórico desta conversa é encerrado após sua resposta.',
  parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  permission: 'ANY_MEMBER',
  scope: 'CONVERSATION',
  async run() {
    return { output: { ok: true }, memory: 'Usuário encerrou o assunto.', control: { kind: 'NEW_TOPIC' } };
  },
};
