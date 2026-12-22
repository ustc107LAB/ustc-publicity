import { esc } from '../ui.js';
import { formEnd } from '../actions/shared.js';

export function updateSettingsTransport(form, settings) {
  const key = form?.elements?.apiKey;
  if (!key) return;
  const local = form.elements.transport.value === 'browser';
  const saved = local
    ? settings?.hasBrowserConfig || settings?.source === 'browser'
    : settings?.hasPersonalConfig;
  key.required = !saved && (local || !settings?.hasSharedConfig);
  key.placeholder = saved
    ? '所选请求方式已保存 Key；留空保留'
    : local
      ? '本机直连必须填写个人 API Key'
      : settings?.hasSharedConfig
        ? '可选；留空使用共享模型'
        : '请输入服务器请求使用的 API Key';
}

export function settingsForm(settings) {
  const local = settings?.source === 'browser';
  const personal = settings?.hasPersonalConfig || local;
  const shared = settings?.hasSharedConfig;
  const preferences = settings?.preferences || {
    answerStyle: 'balanced',
    customInstructions: '',
    shareMaterials: true,
    shareLiveData: true,
    shareHistory: true,
  };
  const providerNotice = local
    ? '本机直连已按账号保存，换设备登录也可使用；Key 留空保留已有配置。'
    : personal
      ? '当前使用个人模型配置，不受站内 token 额度限制。API Key 留空表示不更换。'
      : shared
        ? 'API Key 可留空以继续使用共享模型；共享额度为全体成员每日 1000 万 token。填写个人 Key 后不受站内额度限制。'
        : '当前没有共享模型，请填写个人 API Key、请求地址和模型名称。';
  const apiKeyField = personal
    ? 'placeholder="已保存；留空表示不更换"'
    : shared
      ? 'placeholder="可选；留空继续使用共享模型"'
      : 'placeholder="请输入你的 API Key" required';
  const browserOrigins = Array.isArray(settings?.browserOrigins)
    ? settings.browserOrigins.filter((value) => typeof value === 'string' && value)
    : [];
  const browserAllowlist = browserOrigins.length
    ? `；本机直连仅支持已获准的地址：${browserOrigins.map((value) => esc(value)).join('、')}`
    : '';
  return `<form data-form="assistant-settings"><label>请求方式<select name="transport"><option value="browser" ${local || settings?.source === 'none' ? 'selected' : ''}>本机校园网直连（使用当前电脑或手机的网络）</option><option value="server" ${!local && settings?.source !== 'none' ? 'selected' : ''}>服务器请求（原有方式）</option></select></label><div class="notice">本机直连：配置按账号同步，Key 在服务器加密保存，仅向当前登录的本人账号提供；退出登录不会删除账号配置；设备须连接校园网，API 须允许浏览器跨域。服务器请求：Key 在服务器加密保存，请求使用服务器网络。两种模式均保留服务器上的对话记录，保存时测试连接。</div><p class="small">${providerNotice}</p><label>API Key<input type="password" name="apiKey" maxlength="1000" autocomplete="new-password" ${apiKeyField}></label><label>请求地址<input type="url" name="baseUrl" maxlength="500" required value="${esc(settings?.baseUrl || 'https://api.llm.ustc.edu.cn/v1')}" placeholder="https://api.llm.ustc.edu.cn/v1"></label><label>模型名称<input name="model" maxlength="120" required value="${esc(settings?.model || 'deepseek-flash')}" placeholder="deepseek-flash"></label><label class="check"><input type="hidden" name="visionEnabled" value="false"><input type="checkbox" name="visionEnabled" ${preferences.visionEnabled ? 'checked' : ''}> 当前模型支持识图，向模型发送本轮上传的图片</label><p class="muted">仅当所填模型的 Chat Completions 接口支持图片输入时勾选。保存时的连接检测只验证文字；图片会发送给当前模型，后续追问不会自动重发原图。</p><p class="muted">请填写模型服务的 HTTPS API 根地址${browserAllowlist}。服务器模式不允许内网地址，本机模式不提供失败后的服务器回退。系统会自动追加 <code>/chat/completions</code>。</p><section class="form-section"><h3>回答偏好</h3><label>回答详细程度<select name="answerStyle"><option value="concise" ${preferences.answerStyle === 'concise' ? 'selected' : ''}>简洁</option><option value="balanced" ${preferences.answerStyle === 'balanced' ? 'selected' : ''}>均衡</option><option value="detailed" ${preferences.answerStyle === 'detailed' ? 'selected' : ''}>详细</option><option value="unlimited" ${preferences.answerStyle === 'unlimited' ? 'selected' : ''}>不限长度</option></select></label><p class="muted">“不限长度”仍受模型服务能力、请求超时和共享模型每日额度限制。</p><label>个人表达偏好（可选）<textarea name="customInstructions" maxlength="500" placeholder="例如：先给结论，再解释原因；活动通知使用正式语气。">${esc(preferences.customInstructions || '')}</textarea></label></section><section class="form-section"><h3>允许发送给模型的数据</h3><input type="hidden" name="shareMaterials" value="false"><label class="check"><input type="checkbox" name="shareMaterials" ${preferences.shareMaterials ? 'checked' : ''}> 检索到的工作资料与附件摘录</label><input type="hidden" name="shareLiveData" value="false"><label class="check"><input type="checkbox" name="shareLiveData" ${preferences.shareLiveData ? 'checked' : ''}> 当前账号有权查看的实时任务数据</label><input type="hidden" name="shareHistory" value="false"><label class="check"><input type="checkbox" name="shareHistory" ${preferences.shareHistory ? 'checked' : ''}> 本对话历史和较早对话摘要</label></section>${formEnd('保存并测试连接')}${settings?.canManageUsage ? '<div class="row wrap"><button type="button" data-action="assistant-quality">查看质量概况</button><button type="button" data-action="assistant-reindex-materials">重新建立资料索引</button></div>' : ''}${personal ? `<button type="button" class="danger assistant-remove-settings" data-action="assistant-remove-settings">${local ? '删除账号直连配置' : '删除服务器个人配置'}</button>` : ''}${!local && settings?.hasBrowserConfig ? '<button type="button" class="danger assistant-remove-settings" data-action="assistant-remove-browser-settings">删除账号中停用的直连配置</button>' : ''}</form>`;
}
