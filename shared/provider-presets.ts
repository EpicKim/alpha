import type { CustomProviderProtocol } from './types'

// API-key endpoints from Magpie's internal/provider/presets.go. Each template
// becomes an ordinary editable Alpha source. Model discovery runs with its key.
interface ProviderPreset {
  name: string
  baseUrl: string
  protocol: CustomProviderProtocol
  model?: string
}

function preset(name: string, baseUrl: string, protocol: CustomProviderProtocol = 'openai-completions', model?: string): ProviderPreset {
  return { name, baseUrl, protocol, model }
}

export const vendorPresets = [
  preset('OpenAI', 'https://api.openai.com/v1', 'openai-responses', 'gpt-5.4'),
  preset('Anthropic', 'https://api.anthropic.com', 'anthropic-messages', 'claude-sonnet-4-6'),
  preset('Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'openai-completions', 'gemini-2.5-flash'),
  preset('DeepSeek', 'https://api.deepseek.com/v1', 'openai-completions', 'deepseek-v4-flash'),
  preset('Kimi（中国）', 'https://api.moonshot.cn/v1'),
  preset('Kimi（国际）', 'https://api.moonshot.ai/v1'),
  preset('Kimi Code（中国）', 'https://api.kimi.com/coding/v1', 'openai-completions', 'kimi-for-coding'),
  preset('Kimi Code（国际）', 'https://api.kimi.ai/coding/v1', 'openai-completions', 'kimi-for-coding'),
  preset('智谱 GLM', 'https://open.bigmodel.cn/api/paas/v4'),
  preset('智谱 GLM Coding Plan', 'https://open.bigmodel.cn/api/coding/paas/v4', 'openai-completions', 'glm-5.3'),
  preset('Z.ai', 'https://api.z.ai/api/paas/v4'),
  preset('Z.ai Coding Plan', 'https://api.z.ai/api/coding/paas/v4'),
  preset('MiniMax（中国）', 'https://api.minimaxi.com/v1', 'openai-completions', 'MiniMax-M2.7'),
  preset('MiniMax（国际）', 'https://api.minimax.io/v1', 'openai-completions', 'MiniMax-M2.7'),
  preset('阶跃星辰 Step Plan', 'https://api.stepfun.ai/step_plan/v1'),
  preset('阶跃星辰 Step Plan（中国）', 'https://api.stepfun.com/step_plan/v1'),
  preset('阶跃星辰（中国）', 'https://api.stepfun.com/v1'),
  preset('阶跃星辰（国际）', 'https://api.stepfun.ai/v1'),
  preset('小米 MiMo', 'https://api.xiaomimimo.com/v1'),
  preset('小米 MiMo Token Plan（中国）', 'https://token-plan-cn.xiaomimimo.com/v1'),
  preset('小米 MiMo Token Plan（新加坡）', 'https://token-plan-sgp.xiaomimimo.com/v1'),
  preset('小米 MiMo Token Plan（欧洲）', 'https://token-plan-ams.xiaomimimo.com/v1'),
  preset('美团 LongCat', 'https://api.longcat.chat/openai/v1'),
  preset('百度千帆', 'https://qianfan.baidubce.com/v2'),
  preset('百度千帆个人 Token Plan', 'https://qianfan.baidubce.com/v2/tokenplan/personal', 'openai-completions', 'qianfan-code-latest'),
  preset('腾讯云 TokenHub（中国）', 'https://tokenhub.tencentmaas.com/v1'),
  preset('腾讯云 TokenHub（国际）', 'https://tokenhub-intl.tencentmaas.com/v1'),
  preset('腾讯云 Token Plan（中国）', 'https://tokenhub.tencentmaas.com/plan/v3', 'openai-completions', 'tc-code-latest'),
  preset('腾讯云企业 Token Plan（国际）', 'https://tokenhub-intl.tencentmaas.com/plan/v3', 'openai-completions', 'auto'),
  preset('华为云 MaaS', 'https://api.modelarts-maas.com/openai/v1'),
  preset('华为云 MaaS Token Plan', 'https://api.modelarts-maas.com/plan/v2', 'openai-completions', 'glm-5.3'),
  preset('xAI', 'https://api.x.ai/v1'),
  preset('阿里云百炼', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai-completions', 'qwen-plus'),
  preset('阿里云百炼（国际）', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'),
  preset('百炼 Token Plan（中国）', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'openai-completions', 'auto'),
  preset('阿里云 Token Plan（国际）', 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', 'openai-completions', 'auto'),
  preset('千问 Token Plan', 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', 'openai-completions', 'auto'),
  preset('Qwen Cloud Token Plan', 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', 'openai-completions', 'auto'),
  preset('火山方舟', 'https://ark.cn-beijing.volces.com/api/v3'),
  preset('火山方舟 Agent Plan', 'https://ark.cn-beijing.volces.com/api/plan/v3', 'openai-completions', 'ark-code-latest'),
  preset('火山方舟 Coding Plan', 'https://ark.cn-beijing.volces.com/api/coding/v3', 'openai-completions', 'ark-code-latest'),
  preset('Mistral', 'https://api.mistral.ai/v1'),
  preset('Groq', 'https://api.groq.com/openai/v1'),
  preset('Ollama Cloud', 'https://ollama.com/v1'),
  preset('Nous Portal', 'https://inference-api.nousresearch.com/v1'),
]

export const gatewayPresets = [
  preset('OpenRouter', 'https://openrouter.ai/api/v1'),
  preset('硅基流动', 'https://api.siliconflow.cn/v1'),
  preset('硅基流动（国际）', 'https://api.siliconflow.com/v1'),
  preset('Vercel AI Gateway', 'https://ai-gateway.vercel.sh/v1'),
  preset('GMI Cloud', 'https://api.gmi-serving.com/v1'),
  preset('OpenCode Go', 'https://opencode.ai/inference/go/openai/v1'),
  preset('Together AI', 'https://api.together.xyz/v1'),
  preset('Fireworks', 'https://api.fireworks.ai/inference/v1'),
  preset('NVIDIA NIM', 'https://integrate.api.nvidia.com/v1'),
  preset('魔搭 ModelScope', 'https://api-inference.modelscope.cn/v1'),
  preset('AiHubMix', 'https://aihubmix.com/v1'),
  preset('302.AI', 'https://api.302.ai/v1'),
  preset('CherryIN', 'https://open.cherryin.ai/v1'),
]

export const providerPresets = [...vendorPresets, ...gatewayPresets]
