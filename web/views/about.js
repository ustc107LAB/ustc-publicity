import { S } from '../state.js';
import { esc } from '../ui.js';
import { modal } from '../actions/shared.js';

export function showAbout() {
  const name = esc(S.me?.nickname || S.me?.name || '创作者');
  const assistantEnabled = S.config.assistantEnabled;
  modal(
    '关于宣传部协作台',
    `<section class="about-intro">
      <button type="button" class="about-pet-scene assistant-pet-button" data-action="assistant-open" aria-label="和小宣对话" ${assistantEnabled ? '' : 'disabled'}>
        <span class="pet-spark pet-spark-one"></span><span class="pet-spark pet-spark-two"></span><span class="pet-orbit"></span>
        <span class="pet"><span class="pet-antenna"></span><span class="pet-face"><i></i><i></i><b></b></span><span class="pet-cheek pet-cheek-left"></span><span class="pet-cheek pet-cheek-right"></span></span>
        <span class="pet-shadow"></span>
      </button>
      <div class="about-copy"><p class="about-kicker">HELLO，${name}</p>
        <h3>让每一份热情都有回响</h3>
        <p>这里是中国科学技术大学网络空间安全学院学生会宣传部的协作空间：发现任务、清晰交接、沉淀完成的作品。</p>
        <p class="about-pet-note">${assistantEnabled ? '小宣可以查询协作台信息，也能回答简单日常问题，点击它聊一聊吧。' : '小宣会在这里守候每一次灵感、认领和验收。'}</p>
        ${assistantEnabled ? '<button type="button" class="primary assistant-about-button" data-action="assistant-open">问问小宣</button>' : ''}
      </div>
    </section>
    <section class="about-features" aria-label="协作台功能">
      <div><strong>清楚分工</strong><span>任务、岗位与进度一目了然</span></div>
      <div><strong>安心交付</strong><span>成果审核后沉淀为共享作品</span></div>
      <div><strong>持续协作</strong><span>资料、通知与记录都留在同一处</span></div>
    </section><p class="about-footer">愿每一次认真完成，都能成为下一次创作的起点。</p>`,
    true,
  );
}
