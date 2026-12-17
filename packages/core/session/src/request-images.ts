import type { ContentBlock, ModelMessage } from './types.ts'

type ImageRef = Extract<ContentBlock, { type: 'image-ref' }>

export function requestImageKey(ref: Pick<ImageRef, 'hash' | 'mediaType'>): string {
  return `${ref.mediaType}:${ref.hash}`
}

export function missingRequestImage(ref: ImageRef): ContentBlock {
  return { type: 'text', text: `[图片附件缺失：${ref.hash.slice(0, 12)}]` }
}

/** 只映射请求消息中的图片引用，保留消息角色、工具关联和其他附件。 */
export function mapRequestImages(message: ModelMessage, replace: (ref: ImageRef) => ContentBlock): ModelMessage {
  if (typeof message.content === 'string') return message
  if (!message.content.some(block => block.type === 'image-ref')) return message
  return { ...message, content: message.content.map(block => block.type === 'image-ref' ? replace(block) : block) }
}
