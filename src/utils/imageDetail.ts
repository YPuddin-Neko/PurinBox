/**
 * image_url.detail 的可选值因模型而异，空字符串表示不发送该字段。
 * 预设保留用户选择，后端在任务开始时通过 adapt_image_detail 适配模型。
 */
export const IMAGE_DETAIL_OPTIONS = (t: (key: string) => string) => [
  { value: '', label: t('llmApi.imageDetailDefault') },
  { value: 'auto', label: `${t('llmApi.imageDetailAuto')} (auto)` },
  { value: 'low', label: `${t('llmApi.imageDetailLow')} (low)` },
  { value: 'high', label: `${t('llmApi.imageDetailHigh')} (high)` },
  { value: 'original', label: `${t('llmApi.imageDetailOriginal')} (original)` },
];
