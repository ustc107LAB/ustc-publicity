export const assistantState = {
  conversations: [],
  activeConversation: null,
  messages: [],
  settings: null,
  pending: false,
  semesterStarting: false,
  lastError: '',
  lastFailedQuestion: '',
  selectedAssistantFiles: [],
  streamingAnswer: '',
  streamingStatus: '',
  announcement: '',
  currentRequest: null,
  entryContext: null,
  returnHash: '#all',
  renderedConversationId: null,
  assistantEpoch: 0,
};
export const questionDrafts = new Map();
export const operationMode = () =>
  assistantState.activeConversation?.operationMode ||
  assistantState.activeConversation?.operation_mode ||
  'chat';
