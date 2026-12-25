// テストケースの截图。Notion ページの本文に画像ブロックとして保存する。
// TestCase 画面と、案件の関連テストケース詳細で共用する。
// 追加・削除とも画面上で溜めておき、詳細ダイアログの「保存」で save() を呼んだときに反映する。
import { useEffect, useState } from 'react';
import { AlertCircle, Loader2, Undo2, X } from 'lucide-react';
import { ScreenshotButtons, ScreenshotThumbs, useBugScreenshots } from './BugScreenshots';

type SavedImage = { id: string; url: string };

async function readError(res: Response, fallback: string): Promise<Error> {
  const body = await res.json().catch(() => ({}));
  return new Error((body as { error?: string }).error || fallback);
}

export function useTestcaseImages(pageId: string | null) {
  const shots = useBugScreenshots();
  const [images, setImages] = useState<SavedImage[]>([]);
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  // 未保存の追加・削除を捨てる
  const reset = () => {
    shots.clear();
    setRemovedIds([]);
  };

  // 別のケースへ移ったら、前のケースの内容を残さない
  useEffect(() => {
    setImages([]);
    reset();
  }, [pageId]);

  useEffect(() => {
    if (!pageId) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    fetch(`/api/testcase/${encodeURIComponent(pageId)}/images`)
      .then(async (res) => {
        if (!res.ok) throw await readError(res, '截图の取得に失敗しました');
        return res.json() as Promise<{ items: SavedImage[] }>;
      })
      .then((d) => { if (!cancelled) setImages(d.items); })
      .catch((e) => { if (!cancelled) setLoadError(e instanceof Error ? e.message : '截图の取得に失敗しました'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [pageId, version]);

  const dirty = shots.screenshots.length > 0 || removedIds.length > 0;

  const save = async () => {
    if (!pageId || !dirty) return;
    if (shots.screenshots.some((s) => s.error)) {
      throw new Error('アップロードに失敗した截图があります。× で外してから保存してください');
    }
    const res = await fetch(`/api/testcase/${encodeURIComponent(pageId)}/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageIds: shots.imageIds, removeIds: removedIds }),
    });
    if (!res.ok) throw await readError(res, '截图の保存に失敗しました');
    // 保存済みにしてから読み直す (項目の更新が失敗して再保存しても二重に追加されない)
    setImages((prev) => prev.filter((i) => !removedIds.includes(i.id)));
    reset();
    setVersion((v) => v + 1);
  };

  const toggleRemove = (id: string) =>
    setRemovedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  return { shots, images, removedIds, loading, loadError, dirty, uploading: shots.uploading, reset, save, toggleRemove };
}

export function TestcaseImages({ state, editing, saving }: {
  state: ReturnType<typeof useTestcaseImages>;
  editing: boolean;
  saving: boolean;
}) {
  const { shots, images, removedIds, loading, loadError, toggleRemove } = state;
  const [zoomUrl, setZoomUrl] = useState<string | null>(null);

  // 編集中はどこにフォーカスがあっても Ctrl+V で画像を追加できる。
  // Excel のセルのように文字も含む場合は、入力欄への通常の貼り付けを優先する
  const canPaste = editing && !saving && !shots.editor;
  useEffect(() => {
    if (!canPaste) return;
    const onPaste = (e: ClipboardEvent) => {
      if (e.clipboardData?.types.includes('text/plain')) return;
      shots.handlePaste(e);
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  });

  // 拡大表示中の Esc は拡大だけを閉じる (詳細ダイアログの Esc より先に受け取る)
  useEffect(() => {
    if (!zoomUrl) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setZoomUrl(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [zoomUrl]);

  return (
    <div className={`space-y-1 ${saving ? 'pointer-events-none opacity-60' : ''}`}>
      <div className="flex items-center gap-2">
        <p className="text-xs font-bold text-neutral-700">截图</p>
        {editing && (
          <>
            <ScreenshotButtons shots={shots} />
            <span className="text-xs text-neutral-400">Ctrl+V で貼り付け可</span>
          </>
        )}
        {loading && <Loader2 size={12} className="animate-spin text-neutral-400" />}
      </div>
      {loadError && (
        <p className="flex items-center gap-1 text-xs text-red-600"><AlertCircle size={12} />{loadError}</p>
      )}
      {!loading && !loadError && images.length === 0 && shots.screenshots.length === 0 && (
        <p className="text-sm text-neutral-400">-</p>
      )}
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {images.map((img) => {
            const removed = removedIds.includes(img.id);
            return (
              <div key={img.id} className="relative w-40 h-28 rounded-lg overflow-hidden border border-neutral-200 bg-neutral-50">
                <button type="button" onClick={() => setZoomUrl(img.url)} title="拡大表示" className="w-full h-full cursor-zoom-in">
                  <img src={img.url} alt="截图" className={`w-full h-full object-contain ${removed ? 'opacity-20' : ''}`} />
                </button>
                {editing && removed && (
                  <span className="absolute bottom-1 left-1 text-xs text-red-600 pointer-events-none">保存時に削除</span>
                )}
                {editing && (
                  <button
                    type="button"
                    onClick={() => toggleRemove(img.id)}
                    title={removed ? '削除を取り消す' : '削除'}
                    aria-label={removed ? '削除を取り消す' : '削除'}
                    className="absolute top-1 right-1 rounded-full bg-black/50 text-white p-1 hover:bg-black/70"
                  >
                    {removed ? <Undo2 size={12} /> : <X size={12} />}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {editing && <ScreenshotThumbs shots={shots} />}
      {editing && shots.editor}
      {zoomUrl && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6 cursor-zoom-out" onClick={() => setZoomUrl(null)}>
          <img src={zoomUrl} alt="截图" className="max-w-full max-h-full object-contain" />
        </div>
      )}
    </div>
  );
}
