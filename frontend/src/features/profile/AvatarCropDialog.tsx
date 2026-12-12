import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { api } from '../../api/client';

type Crop = { x: number; y: number; zoom: number };
type LocalPhoto = { file: File; crop?: Crop };
export type AvatarCropSource = LocalPhoto | { avatarId: string };
export type AvatarCropResult = { file: File; original: { file: File; crop: Crop } };

const OUTPUT_SIZE = 512;
const MAX_PIXELS = 20_000_000;
const MAX_ZOOM = 3;
const DIRECTIONS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

function cropSize(image: ImageBitmap, zoom: number) {
  return Math.min(image.width, image.height) / zoom;
}

function clampCrop(image: ImageBitmap, crop: Crop): Crop {
  const half = cropSize(image, crop.zoom) / 2;
  return {
    ...crop,
    x: Math.max(half, Math.min(crop.x, image.width - half)),
    y: Math.max(half, Math.min(crop.y, image.height - half)),
  };
}

class PhotoLoadError extends Error {}

async function validateLocalPhoto(file: File) {
  const data = new DataView(await file.arrayBuffer());
  const formatError = new PhotoLoadError('O arquivo não corresponde ao formato JPEG, PNG ou WebP selecionado.');
  if (data.byteLength < 12) throw formatError;

  if (file.type === 'image/jpeg') {
    if (data.getUint16(0) !== 0xffd8 || data.getUint8(2) !== 0xff) throw formatError;
    return;
  }

  if (file.type === 'image/webp') {
    if (data.getUint32(0) !== 0x52494646 || data.getUint32(8) !== 0x57454250) throw formatError; // RIFF, WEBP
    if (data.byteLength > 20 && data.getUint32(12) === 0x56503858 && (data.getUint8(20) & 0x02)) { // VP8X
      throw new PhotoLoadError('Escolha uma imagem sem animação.');
    }
    return;
  }

  if (data.getUint32(0) !== 0x89504e47 || data.getUint32(4) !== 0x0d0a1a0a) throw formatError;
  // Em um PNG animado, o bloco acTL vem antes do primeiro bloco IDAT.
  for (let offset = 8; offset + 12 <= data.byteLength; offset += data.getUint32(offset) + 12) {
    const chunk = data.getUint32(offset + 4);
    if (chunk === 0x6163544c) throw new PhotoLoadError('Escolha uma imagem sem animação.');
    if (chunk === 0x49444154) return;
  }
}

async function loadPhoto(source: AvatarCropSource, signal: AbortSignal) {
  if ('file' in source) {
    if (source.crop === undefined) await validateLocalPhoto(source.file);
    return source.file;
  }
  const access = await api.avatarAccess();
  if (access.avatarId !== source.avatarId) throw new PhotoLoadError('A foto do perfil mudou. Atualize a página e tente novamente.');
  const response = await fetch(access.url, { signal, cache: 'no-store' });
  if (!response.ok) throw new PhotoLoadError('Não foi possível carregar a foto atual. Tente novamente ou escolha outra imagem.');
  return new File([await response.blob()], 'foto-atual');
}

export function AvatarCropDialog({ source, onCancel, onApply }: {
  source: AvatarCropSource;
  onCancel: () => void;
  onApply: (result: AvatarCropResult) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const applyingRef = useRef(false);
  const [photo, setPhoto] = useState<{ file: File; image: ImageBitmap } | null>(null);
  const [crop, setCrop] = useState<Crop | null>(null);
  const [error, setError] = useState('');
  const [applying, setApplying] = useState(false);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let bitmap: ImageBitmap | undefined;
    async function load() {
      const file = await loadPhoto(source, controller.signal);
      if (controller.signal.aborted) return;
      const image = await createImageBitmap(file);
      if (controller.signal.aborted) {
        image.close();
        return;
      }
      bitmap = image;
      if (image.width * image.height > MAX_PIXELS) throw new PhotoLoadError('Escolha uma imagem de até 20 megapixels.');
      const initial = ('crop' in source ? source.crop : undefined) ?? { x: image.width / 2, y: image.height / 2, zoom: 1 };
      setPhoto({ file, image });
      setCrop(clampCrop(image, initial));
    }
    void load().catch((cause: unknown) => {
      if (!controller.signal.aborted) {
        setError(cause instanceof PhotoLoadError ? cause.message : 'Não foi possível abrir a imagem. Tente novamente ou escolha outra foto.');
      }
    });
    return () => {
      controller.abort();
      bitmap?.close();
    };
  }, [source]);

  useLayoutEffect(() => {
    if (!photo || !crop) return;
    const context = canvasRef.current?.getContext('2d');
    if (!context) {
      setError('Não foi possível gerar a prévia da foto.');
      return;
    }
    const size = cropSize(photo.image, crop.zoom);
    context.clearRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
    context.imageSmoothingQuality = 'high';
    context.drawImage(photo.image, crop.x - size / 2, crop.y - size / 2, size, size, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
  }, [photo, crop]);

  function move(horizontal: number, vertical: number) {
    if (!photo || applyingRef.current) return;
    setCrop((current) => {
      if (!current) return current;
      const size = cropSize(photo.image, current.zoom);
      return clampCrop(photo.image, { ...current, x: current.x - horizontal * size, y: current.y - vertical * size });
    });
  }

  function startDrag(event: PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0 || !event.isPrimary || applyingRef.current) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function drag(event: PointerEvent<HTMLCanvasElement>) {
    const previous = dragRef.current;
    if (previous?.id !== event.pointerId) return;
    const { width, height } = event.currentTarget.getBoundingClientRect();
    move((event.clientX - previous.x) / width, (event.clientY - previous.y) / height);
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function moveWithKeyboard(event: KeyboardEvent<HTMLCanvasElement>) {
    const direction = DIRECTIONS[event.key];
    if (!direction) return;
    event.preventDefault();
    move(direction[0] / 40, direction[1] / 40);
  }

  function apply() {
    const canvas = canvasRef.current;
    if (!canvas || !photo || !crop || applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    setError('');
    canvas.toBlob((blob) => {
      if (!canvas.isConnected) return;
      if (!blob) {
        applyingRef.current = false;
        setApplying(false);
        setError('Não foi possível aplicar o enquadramento. Tente novamente.');
        return;
      }
      onApply({ file: new File([blob], 'foto-perfil.png', { type: blob.type }), original: { file: photo.file, crop } });
    }, 'image/png');
  }

  return <dialog ref={dialogRef} className="profile-crop" aria-labelledby="profile-crop-title"
    onCancel={(event) => { event.preventDefault(); if (!applyingRef.current) onCancel(); }}>
    <h2 id="profile-crop-title">Ajustar foto</h2>
    {photo && crop ? <>
      <p id="profile-crop-hint">Arraste a foto ou use as setas do teclado para posicioná-la.</p>
      <canvas ref={canvasRef} className="profile-crop__preview" width={OUTPUT_SIZE} height={OUTPUT_SIZE}
        tabIndex={0} aria-label="Prévia do enquadramento" aria-describedby="profile-crop-hint"
        onKeyDown={moveWithKeyboard} onPointerDown={startDrag} onPointerMove={drag}
        onLostPointerCapture={() => { dragRef.current = null; }} />
      <label className="profile-crop__zoom">
        <span>Zoom</span>
        <input type="range" min={1} max={MAX_ZOOM} step={0.01} value={crop.zoom} disabled={applying}
          onChange={(event) => setCrop(clampCrop(photo.image, { ...crop, zoom: event.target.valueAsNumber }))} />
      </label>
    </> : !error && <p role="status">Carregando foto…</p>}
    {error && <p className="profile-crop__error" role="alert">{error}</p>}
    <div className="profile-crop__actions">
      <button type="button" className="button" disabled={applying} onClick={onCancel}>Cancelar</button>
      <button type="button" className="button button--primary" disabled={!photo || applying} onClick={apply}>Aplicar</button>
    </div>
  </dialog>;
}
