import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { editImage, imagePath, uuid, type ImageEdit, type TaskImage } from './api';
import { Icon } from './icons';
import { addFiles, discard, forget, record, retry, useFinished, useUploads, type Upload } from './imageUploads';
import './task-images.css';

// A saved image can be edited. A linked one belongs to the description.
type Picture = { key: string; url: string; caption: string; image?: TaskImage };

/** An image served by this canvas. Other addresses stay plain links and are never fetched. */
export function linkedImage(link: string) {
  const url = URL.parse(link);
  return url?.origin === location.origin && (/^\/assets\/[^/]+\.(?:png|jpe?g|webp|gif|avif|svg)$/i.test(url.pathname) ||
    /^\/api\/spaces\/[^/]+\/items\/[^/]+\/images\/[^/]+$/.test(url.pathname)) ? url.pathname : undefined;
}

const looksLikeImage = (file: File) => file.type.startsWith('image/') || /\.(?:hei[cf]|avif)$/i.test(file.name);

// Text wins inside a field, except the file name that Finder adds to a file.
function pastedImages(event: ClipboardEvent) {
  const files = [...event.clipboardData?.files ?? []].filter(looksLikeImage);
  const text = event.clipboardData?.getData('text/plain').trim();
  const typing = event.target instanceof Element && event.target.matches('input, textarea');
  return typing && text && !files.some(file => text.includes(file.name)) ? [] : files;
}

function kindLabel(image?: TaskImage) {
  return image ? image.type.replace(/^image\//, '').replace('+xml', '').toUpperCase() : 'Image';
}

export function TaskImages({ space, item, images = [], links = [], draft = false, pick }: {
  space: string; item: string; images?: TaskImage[]; links?: string[];
  /** The item does not exist yet. Uploads start once it does. */
  draft?: boolean;
  /** Opens the file picker, for a button elsewhere. */
  pick?: Ref<() => void>;
}) {
  const section = useRef<HTMLElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const uploads = useUploads().filter(upload => upload.item === item);
  const local = useFinished().filter(image => image.taskId === item);
  const [open, setOpen] = useState<string>();
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
  const [problem, setProblem] = useState<string>();

  // Once a canvas read has caught up, it decides again.
  useEffect(() => {
    forget(image => image.taskId === item && images.some(i => i.id === image.id && i.revision >= image.revision));
  }, [images, item]);
  useEffect(() => () => forget(image => image.taskId === item && image.removed), [item]);
  useImperativeHandle(pick, () => () => picker.current!.click());

  useEffect(() => {
    const sheet = section.current!.closest('dialog')!;
    const add = (files: File[]) => addFiles(space, item, files, draft);
    const inside = (event: Event) => event.target instanceof Node && sheet.contains(event.target);
    function paste(event: ClipboardEvent) {
      if (event.defaultPrevented || !(inside(event) || (event.target === document.body && !document.querySelector('dialog:modal')))) return;
      const files = pastedImages(event);
      if (!files.length) return;
      event.preventDefault();
      add(files);
    }
    const holdsFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files');
    function over(event: DragEvent) {
      if (!holdsFiles(event)) return;
      // A file dropped beside the sheet would replace the whole canvas.
      event.preventDefault();
      event.dataTransfer!.dropEffect = inside(event) ? 'copy' : 'none';
      sheet.toggleAttribute('data-drop-images', inside(event));
    }
    function leave(event: DragEvent) { if (!event.relatedTarget) sheet.removeAttribute('data-drop-images'); }
    function drop(event: DragEvent) {
      if (!holdsFiles(event)) return;
      event.preventDefault();
      sheet.removeAttribute('data-drop-images');
      if (inside(event)) add([...event.dataTransfer!.files]);
    }
    // Dismissing the picker fires a cancel event that would close the sheet.
    const input = picker.current!;
    const stay = (event: Event) => event.stopPropagation();
    input.addEventListener('cancel', stay);
    document.addEventListener('paste', paste);
    document.addEventListener('dragover', over);
    document.addEventListener('dragleave', leave);
    document.addEventListener('drop', drop);
    return () => {
      sheet.removeAttribute('data-drop-images');
      input.removeEventListener('cancel', stay);
      document.removeEventListener('paste', paste);
      document.removeEventListener('dragover', over);
      document.removeEventListener('dragleave', leave);
      document.removeEventListener('drop', drop);
    };
  }, [space, item, draft]);

  // A change made here wins until the canvas read has caught up with it.
  const known = new Map<string, TaskImage & { removed?: boolean }>(images.map(image => [image.id, image]));
  for (const image of local) if ((known.get(image.id)?.revision ?? 0) < image.revision) known.set(image.id, image);
  const saved = [...known.values()].sort((a, b) => a.addedAt - b.addedAt);
  const linked = [...new Set(links.map(linkedImage))].filter((url): url is string => !!url)
    .filter(url => !broken.has(url) && !saved.some(image => imagePath(space, item, image.id) === url));
  const pictures: Picture[] = [
    ...saved.filter(image => !image.removed).map(image => ({ key: image.id, url: imagePath(space, item, image.id), caption: image.caption ?? '', image })),
    ...linked.map(url => ({ key: url, url, caption: decodeURIComponent(url.split('/').at(-1)!) })),
  ];
  const index = pictures.findIndex(picture => picture.key === open);
  const fail = (key: string) => setBroken(current => new Set(current).add(key));

  async function edit(image: TaskImage, command: Pick<ImageEdit, 'action'> & { caption?: string }) {
    setProblem(undefined);
    try {
      record(await editImage(space, item, image.id, { ...command, operation: uuid(), revision: image.revision } as ImageEdit));
      return true;
    } catch (error) {
      setProblem((error as Error).message);
      return false;
    }
  }

  return <section className="task-images" ref={section} aria-label="Images">
    {(saved.length > 0 || linked.length > 0 || uploads.length > 0) && <ul>
      {saved.map(image => image.removed ? <li key={image.id} className="image-removed">
        <span>Image removed</span>
        <button type="button" onClick={() => void edit(image, { action: 'restore-image' })}>Undo</button>
      </li> : <li key={image.id}>
        <Thumbnail picture={pictures.find(p => p.key === image.id)!} broken={broken.has(image.id)} fail={fail} open={setOpen} />
      </li>)}
      {pictures.filter(p => !p.image).map(picture => <li key={picture.key}>
        <Thumbnail picture={picture} broken={false} fail={fail} open={setOpen} />
      </li>)}
      {uploads.map(upload => <UploadTile key={upload.id} upload={upload} />)}
    </ul>}
    <div className="image-add">
      <button type="button" onClick={() => picker.current!.click()}><Icon name="image" />Add images</button>
      <small>or paste or drop them here</small>
    </div>
    <input ref={picker} type="file" accept="image/*" multiple hidden aria-label="Choose images"
      onChange={event => {
        addFiles(space, item, [...event.target.files ?? []], draft);
        event.target.value = '';
      }} />
    {problem && index < 0 && <p role="alert">{problem}</p>}
    {index >= 0 && <Viewer pictures={pictures} index={index} broken={broken.has(pictures[index].key)} fail={fail} problem={problem}
      show={key => { setProblem(undefined); setOpen(key); }} edit={edit} />}
  </section>;
}

function Thumbnail({ picture, broken, fail, open }: {
  picture: Picture; broken: boolean; fail: (key: string) => void; open: (key: string) => void;
}) {
  const { key, url, caption, image } = picture;
  return <>
    <button type="button" className="image-thumb" aria-label={'Open image' + (caption && ' · ' + caption)} onClick={() => open(key)}>
      {broken ? <span className="image-blank"><Icon name="image" /><b>{kindLabel(image)}</b><small>No preview in this browser</small></span>
        : <img src={url} alt="" loading="lazy" decoding="async" onError={() => fail(key)} />}
    </button>
    {caption && <small title={caption}>{caption}</small>}
  </>;
}

function UploadTile({ upload }: { upload: Upload }) {
  const { id, file, url, status, progress, error } = upload;
  const [blank, setBlank] = useState(false);
  const percent = Math.round(progress * 100);
  return <li className="image-upload" data-status={status}>
    <div className="image-thumb">
      {blank ? <span className="image-blank"><Icon name="image" /></span> : <img src={url} alt="" onError={() => setBlank(true)} />}
      {(status === 'sending' || status === 'waiting') && <progress aria-label={'Uploading ' + file.name} max={100} value={status === 'waiting' ? 0 : percent} />}
      <button type="button" className="image-drop" aria-label={(status === 'sending' ? 'Cancel ' : 'Discard ') + file.name}
        onClick={() => discard(u => u.id === id)}><Icon name="close" /></button>
    </div>
    <small title={file.name}>{file.name}</small>
    {status === 'failed' ? <span className="image-failed" role="status">
      <span>{error}</span>{!upload.final && <button type="button" onClick={() => retry(id)}>Retry</button>}
    </span> : <small>{status === 'held' ? 'Uploads when you add it' : status === 'waiting' ? 'Waiting' : percent < 100 ? percent + '%' : 'Saving…'}</small>}
  </li>;
}

function Viewer({ pictures, index, broken, fail, problem, show, edit }: {
  pictures: Picture[]; index: number; broken: boolean; fail: (key: string) => void; problem?: string;
  show: (key?: string) => void;
  edit: (image: TaskImage, command: Pick<ImageEdit, 'action'> & { caption?: string }) => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picture = pictures[index];
  const { image } = picture;
  const [zoomed, setZoomed] = useState(false);
  const [draft, setDraft] = useState<string>();
  const dirty = draft !== undefined && draft.trim() !== picture.caption;
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => { setZoomed(false); setDraft(undefined); }, [picture.key]);

  async function saveCaption() {
    if (!image || !dirty) return true;
    const saved = await edit(image, { action: 'caption-image', caption: draft.trim() });
    if (saved) setDraft(undefined);
    return saved;
  }
  // A caption is saved on the way out. A refused one stays on screen.
  async function leave(key?: string) { if (await saveCaption()) show(key); }
  const step = (by: number) => { const to = pictures[index + by]; if (to) void leave(to.key); };

  return <dialog ref={dialog} className="image-viewer" aria-label={'Image ' + (index + 1) + ' of ' + pictures.length}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); void leave(); }}
    onKeyDown={event => {
      if (event.target instanceof HTMLInputElement) return;
      if (event.key === 'ArrowLeft') step(-1);
      if (event.key === 'ArrowRight') step(1);
    }}>
    <header>
      <span aria-live="polite">{index + 1} of {pictures.length}</span>
      <small>{kindLabel(image)}{image?.width ? ` · ${image.width} × ${image.height}` : ''}</small>
      <a href={picture.url} download aria-label="Download"><Icon name="promote" />Download</a>
      {image && <button type="button" className="danger" onClick={async () => { if (await edit(image, { action: 'remove-image' })) show(); }}>Remove</button>}
      <button type="button" autoFocus aria-label="Close image" onClick={() => void leave()}><Icon name="close" /></button>
    </header>
    <div className="image-stage" data-zoomed={zoomed || undefined} onClick={event => { if (event.target === event.currentTarget) void leave(); }}>
      {broken ? <p className="image-blank"><Icon name="image" />This browser cannot show {kindLabel(image)}. The original is saved. Download it to view it.</p>
        : <img key={picture.key} src={picture.url} alt={picture.caption || 'Image without a caption'} title={zoomed ? 'Fit to screen' : 'Show actual size'}
          onClick={() => setZoomed(!zoomed)} onError={() => fail(picture.key)} />}
      <button type="button" className="image-step" aria-label="Previous image" disabled={index === 0} onClick={() => step(-1)}><Icon name="unfold" /></button>
      <button type="button" className="image-step" aria-label="Next image" disabled={index === pictures.length - 1} onClick={() => step(1)}><Icon name="unfold" /></button>
    </div>
    <footer>
      {image ? <input aria-label="Caption" placeholder="Add a caption" maxLength={1000} value={draft ?? picture.caption}
        data-unsaved-description={dirty} onChange={event => setDraft(event.target.value)} onBlur={() => void saveCaption()}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') { event.preventDefault(); void saveCaption(); }
          if (event.key === 'Escape' && dirty) { event.preventDefault(); event.stopPropagation(); setDraft(undefined); }
        }} /> : <span>{picture.caption} · linked in the description</span>}
      {problem && <p role="alert">{problem}</p>}
    </footer>
  </dialog>;
}
