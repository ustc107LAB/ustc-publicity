import { S } from './state.js';
import { api } from './api.js';
import { navigate } from './router.js';
export function registerBrowserTools() {
  if (document.modelContext?.registerTool) {
    const lifecycle = new AbortController();
    const register = (tool) => {
      try {
        Promise.resolve(
          document.modelContext.registerTool(tool, { signal: lifecycle.signal }),
        ).catch(() => {});
      } catch {}
    };
    register({
      name: 'list_publicity_tasks',
      title: '查看宣传部任务',
      description: '读取当前账号有权查看的任务摘要，不修改任务。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      async execute(input) {
        if (!S.me) throw Error('请先登录');
        if (input && Object.keys(input).length) throw Error('此工具不接受参数');
        const tasks = await api('/api/tasks');
        return tasks.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          deadline: t.deadline,
          filled: t.filled,
          capacity: t.capacity,
        }));
      },
    });
    register({
      name: 'open_publicity_task',
      title: '打开任务详情',
      description: '在当前页面打开指定任务，供用户查看或开始认领，不会认领或提交任务。',
      inputSchema: {
        type: 'object',
        properties: { taskId: { type: 'string' } },
        required: ['taskId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      async execute(input) {
        if (!S.me) throw Error('请先登录');
        if (
          !input ||
          typeof input.taskId !== 'string' ||
          !/^[a-f0-9-]{36}$/.test(input.taskId) ||
          Object.keys(input).length !== 1
        )
          throw Error('任务 ID 格式无效');
        await api('/api/tasks/' + input.taskId);
        history.replaceState(null, '', '#task/' + input.taskId);
        await navigate();
        return { openedTaskId: input.taskId };
      },
    });
    window.addEventListener('pagehide', () => lifecycle.abort(), { once: true });
  }
}
