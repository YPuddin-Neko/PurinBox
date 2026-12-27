import type { BboxRegion } from './bboxRegions';

type Box = BboxRegion['box'];
export type Border = 'left' | 'right' | 'up' | 'down';
export type MossCaption = {
  caption: { long: string; medium: string; short: string };
  watermark: { box_2d: Box; label: string }[];
  borders: (Border | 'none')[];
};
export type MossItem = {
  bbox: Box;
  label: 'character' | 'object' | 'text';
  caption: string;
  text?: string;
  tags?: string[];
  palette?: string[];
};
export type MossLayout = {
  width: number;
  height: number;
  bbox_coord_space: 'abs';
  bbox_format: 'xyxy';
  summary: { caption: string; canvas?: 'single' | 'multi_panel' | 'collage'; meta?: string[]; palette?: string[] };
  items: MossItem[];
};
export type MossDocument = MossCaption | MossLayout;

export function mossText(doc: MossDocument): string[] {
  return 'items' in doc
    ? [doc.summary.caption, ...doc.summary.meta ?? [], ...doc.items.flatMap(item => [item.caption, item.text ?? '', ...item.tags ?? []])]
    : [...Object.values(doc.caption), ...doc.watermark.map(mark => mark.label)];
}

export function toggleBorder(borders: MossCaption['borders'], edge: Border): MossCaption['borders'] {
  const edges = borders.filter(value => value !== 'none');
  if (!edges.includes(edge)) return [...edges, edge];
  const remaining = edges.filter(value => value !== edge);
  return remaining.length ? remaining : ['none'];
}

export function addMossRegion(doc: MossDocument): MossDocument {
  if ('items' in doc) {
    const { width, height } = doc;
    const bbox: Box = [width / 4, height / 4, 3 * width / 4, 3 * height / 4];
    return { ...doc, items: [...doc.items, { label: 'object', caption: '', bbox }] };
  }
  return { ...doc, watermark: [...doc.watermark, { label: '', box_2d: [750, 550, 950, 950] }] };
}

// 编辑器始终以左上角为原点，水印落盘时才交换横纵轴。
export function mossBox(doc: MossDocument, index: number): Box {
  if ('items' in doc) return doc.items[index].bbox;
  const [top, left, bottom, right] = doc.watermark[index].box_2d;
  return [left, top, right, bottom];
}

export function withMossBox(doc: MossDocument, index: number, box: Box): MossDocument {
  const [left, top, right, bottom] = box;
  if (left >= right || top >= bottom) return doc;
  if ('items' in doc) {
    return { ...doc, items: doc.items.map((item, i) => i === index ? { ...item, bbox: box } : item) };
  }
  return { ...doc, watermark: doc.watermark.map((mark, i) => i === index
    ? { ...mark, box_2d: [top, left, bottom, right] } : mark) };
}

export function dragMossBox(doc: MossDocument, index: number, [left, top, right, bottom]: Box): MossDocument {
  const { width, height } = 'items' in doc ? doc : { width: 1000, height: 1000 };
  return withMossBox(doc, index, [
    Math.round(left * width), Math.round(top * height),
    Math.round(right * width), Math.round(bottom * height),
  ]);
}

export interface MossFile {
  path: string;
  moss?: MossDocument;
  moss_sidecar?: boolean;
  originalMoss?: MossDocument;
}

export function mossDirty(image: MossFile) {
  return image.moss !== image.originalMoss;
}

export async function saveMossFiles(files: MossFile[], write: (args: {
  path: string; original: MossDocument; document: MossDocument; sidecar: boolean;
}) => Promise<void>) {
  const sent = new Map<string, MossFile>();
  const failures: { path: string; error: string }[] = [];
  for (const file of files) {
    if (!file.moss || !file.originalMoss || !mossDirty(file)) continue;
    try {
      await write({ path: file.path, original: file.originalMoss, document: file.moss, sidecar: !!file.moss_sidecar });
      sent.set(file.path, file);
    } catch (error) {
      failures.push({ path: file.path, error: String(error) });
    }
  }
  // 保存期间可能又进行了编辑；仅更新写入成功的文件基线。
  const settle = <T extends MossFile>(images: T[]) => images.map(image => {
    const file = sent.get(image.path);
    return file && file.originalMoss === image.originalMoss ? { ...image, originalMoss: file.moss } : image;
  });
  return { failures, settle };
}
