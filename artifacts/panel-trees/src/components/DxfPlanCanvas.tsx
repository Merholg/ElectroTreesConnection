import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { useDXFRenderer } from 'dxf-react';
import { MapPin, RotateCcw } from 'lucide-react';
import type { Point } from '@workspace/api-client-react';
import { Button } from '@workspace/electrotrees-ds/components/ui/button';
import { cn } from '@workspace/electrotrees-ds/lib/utils';

type DxfPlanCanvasProps = {
  content: string;
  points: Point[];
  selectedPointId: number | null;
  savingPointId: number | null;
  onSelectPoint: (pointId: number) => void;
  onPointDrop: (pointId: number, pointCoordX: number, pointCoordY: number) => void;
};

type PointPosition = {
  pointId: number;
  left: number;
  top: number;
  pointCoordX: number;
  pointCoordY: number;
};

type DragState = {
  pointId: number;
  pointerId: number;
};

const ROUNDING_FACTOR = 1000;

function roundedCoordinate(value: number) {
  return Math.round(value * ROUNDING_FACTOR) / ROUNDING_FACTOR;
}

export function DxfPlanCanvas({
  content,
  points,
  selectedPointId,
  savingPointId,
  onSelectPoint,
  onPointDrop,
}: DxfPlanCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const renderer = useDXFRenderer();
  const rendererRef = useRef(renderer);
  rendererRef.current = renderer;
  const pointsRef = useRef(points);
  pointsRef.current = points;

  const dragRef = useRef<DragState | null>(null);
  const raycasterRef = useRef(new THREE.Raycaster());
  const planeRef = useRef(new THREE.Plane(new THREE.Vector3(0, 0, 1), 0));
  const [rendererReady, setRendererReady] = useState(false);
  const [drawingReady, setDrawingReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [unsupportedEntities, setUnsupportedEntities] = useState<string[]>([]);
  const [viewRevision, setViewRevision] = useState(0);
  const [dragPreview, setDragPreview] = useState<{
    pointId: number;
    pointCoordX: number;
    pointCoordY: number;
  } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const controller = rendererRef.current;
    let active = true;
    let resizeObserver: ResizeObserver | undefined;
    let cleanupControls: (() => void) | undefined;
    try {
      controller.initThreeJS(container);
      const webgl = controller.getRenderer();
      if (!webgl) {
        setLoadError('Браузер не смог запустить графический режим WebGL.');
      } else {
        webgl.domElement.style.position = 'absolute';
        webgl.domElement.style.inset = '0';
        webgl.domElement.style.width = '100%';
        webgl.domElement.style.height = '100%';

        const controls = controller.getControls();
        const onViewChange = () => {
          if (active) setViewRevision((revision) => revision + 1);
        };
        controls?.addEventListener('change', onViewChange);
        cleanupControls = () => controls?.removeEventListener('change', onViewChange);

        resizeObserver = new ResizeObserver(() => {
          controller.handleResize(container);
          requestAnimationFrame(onViewChange);
        });
        resizeObserver.observe(container);
        controller.handleResize(container);
        setRendererReady(true);
      }
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Не удалось открыть графический режим.');
    }

    return () => {
      active = false;
      resizeObserver?.disconnect();
      cleanupControls?.();
      controller.cleanup();
    };
  }, []);

  const fitToPlanAndPoints = useCallback(() => {
    const controller = rendererRef.current;
    const scene = controller.getScene();
    if (!scene) return;

    const bounds = new THREE.Box3().setFromObject(scene);
    const offset = controller.getOriginOffset();
    for (const point of pointsRef.current) {
      bounds.expandByPoint(
        new THREE.Vector3(
          point.pointCoordX - offset.x,
          point.pointCoordY - offset.y,
          0,
        ),
      );
    }
    if (!bounds.isEmpty()) controller.zoomToBox(bounds);
  }, []);

  useEffect(() => {
    if (!rendererReady || !content) return;

    let cancelled = false;
    const controller = rendererRef.current;
    setLoadError(null);
    setDrawingReady(false);
    setUnsupportedEntities([]);
    controller.setIsLoading(true);

    const loadDrawing = async () => {
      const data = await controller.parseDXFAsync(content);
      if (!data.entities?.length) {
        throw new Error('В DXF не найдено ни одной геометрической сущности.');
      }
      const unsupported = await controller.displayDXF(data, true);
      if (cancelled) return;
      setUnsupportedEntities(unsupported ?? []);
      setDrawingReady(true);
      requestAnimationFrame(() => {
        if (!cancelled) fitToPlanAndPoints();
      });
    };

    loadDrawing()
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : 'Не удалось прочитать DXF.');
        }
      })
      .finally(() => {
        if (!cancelled) controller.setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [content, fitToPlanAndPoints, rendererReady]);

  const pointPositions = useMemo<PointPosition[]>(() => {
    if (!drawingReady) return [];
    const controller = rendererRef.current;
    const camera = controller.getCamera();
    const canvas = controller.getRenderer()?.domElement;
    if (!camera || !canvas) return [];

    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return [];
    const offset = controller.getOriginOffset();

    return points.flatMap((point) => {
      const preview = dragPreview?.pointId === point.pointId ? dragPreview : null;
      const x = preview?.pointCoordX ?? point.pointCoordX;
      const y = preview?.pointCoordY ?? point.pointCoordY;
      const projected = new THREE.Vector3(x - offset.x, y - offset.y, 0).project(camera);

      if (projected.z < -1 || projected.z > 1) return [];
      const left = ((projected.x + 1) / 2) * rect.width;
      const top = ((1 - projected.y) / 2) * rect.height;
      if (left < -40 || top < -40 || left > rect.width + 40 || top > rect.height + 40) return [];

      return [{
        pointId: point.pointId,
        left,
        top,
        pointCoordX: x,
        pointCoordY: y,
      }];
    });
  }, [drawingReady, dragPreview, points, viewRevision]);

  const planCoordinatesAt = useCallback((clientX: number, clientY: number) => {
    const controller = rendererRef.current;
    const camera = controller.getCamera();
    const canvas = controller.getRenderer()?.domElement;
    if (!camera || !canvas) return null;

    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -(((clientY - rect.top) / rect.height) * 2 - 1),
    );
    const raycaster = raycasterRef.current;
    raycaster.setFromCamera(ndc, camera);
    const world = raycaster.ray.intersectPlane(planeRef.current, new THREE.Vector3());
    if (!world) return null;

    const offset = controller.getOriginOffset();
    return {
      pointCoordX: world.x + offset.x,
      pointCoordY: world.y + offset.y,
    };
  }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>, pointId: number) => {
    if (savingPointId !== null) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { pointId, pointerId: event.pointerId };
    onSelectPoint(pointId);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    const coordinates = planCoordinatesAt(event.clientX, event.clientY);
    if (coordinates) {
      setDragPreview({
        pointId: drag.pointId,
        pointCoordX: coordinates.pointCoordX,
        pointCoordY: coordinates.pointCoordY,
      });
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();

    const coordinates = planCoordinatesAt(event.clientX, event.clientY);
    if (coordinates) {
      onPointDrop(
        drag.pointId,
        roundedCoordinate(coordinates.pointCoordX),
        roundedCoordinate(coordinates.pointCoordY),
      );
    }
    dragRef.current = null;
    setDragPreview(null);
  };

  const handlePointerCancel = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragPreview(null);
  };

  const displayError = loadError ?? renderer.error;

  return (
    <div
      className="relative h-[62vh] min-h-[420px] overflow-hidden rounded-md border border-border bg-background"
      data-testid="dxf-plan-canvas"
    >
      <div ref={containerRef} className="absolute inset-0" data-testid="dxf-render-surface" />
      {drawingReady && (
        <div className="pointer-events-none absolute inset-0 z-10" data-testid="plan-point-overlay">
          {pointPositions.map((position) => {
            const selected = position.pointId === selectedPointId;
            const saving = position.pointId === savingPointId;
            return (
              <button
                key={position.pointId}
                type="button"
                className={cn(
                  'pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 touch-none flex-col items-center gap-0.5 rounded-md px-1.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selected
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-background/90 text-chart-3 hover:bg-primary hover:text-primary-foreground',
                  saving && 'cursor-wait opacity-60',
                )}
                style={{ left: position.left, top: position.top }}
                onPointerDown={(event) => handlePointerDown(event, position.pointId)}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerCancel}
                aria-label={`Переместить точку P${position.pointId}, X ${roundedCoordinate(position.pointCoordX)}, Y ${roundedCoordinate(position.pointCoordY)}`}
                aria-pressed={selected}
                data-testid={`button-plan-point-${position.pointId}`}
              >
                <MapPin className="size-5" aria-hidden="true" />
                <span className="font-mono">P{position.pointId}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between gap-3 p-3">
        <div className="rounded-md border border-border/70 bg-background/90 px-3 py-2 text-xs text-muted-foreground">
          {drawingReady
            ? 'Перетащите маркер, чтобы изменить координаты. Перетаскивание пустого места перемещает план.'
            : 'Загрузка графического плана…'}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="pointer-events-auto bg-background/90"
          onClick={fitToPlanAndPoints}
          disabled={!drawingReady}
          data-testid="button-fit-plan"
        >
          <RotateCcw className="size-4" />
          По размеру плана
        </Button>
      </div>

      {renderer.isLoading && (
        <div className="absolute inset-x-0 bottom-0 z-20 h-1 bg-muted" aria-label="Загрузка DXF">
          <div
            className="h-full bg-primary transition-[width]"
            style={{ width: `${Math.max(5, Math.min(100, renderer.displayProgress * 100))}%` }}
          />
        </div>
      )}

      {displayError && (
        <div
          className="absolute inset-x-4 bottom-4 z-30 rounded-md border border-destructive/40 bg-background/95 p-3 text-sm text-destructive"
          role="alert"
          data-testid="status-dxf-error"
        >
          {displayError}
        </div>
      )}

      {drawingReady && unsupportedEntities.length > 0 && (
        <p
          className="absolute bottom-3 left-3 z-20 max-w-[min(70%,36rem)] rounded-md border border-border/70 bg-background/90 px-3 py-2 text-xs text-muted-foreground"
          data-testid="status-dxf-unsupported"
        >
          Часть объектов не отображается: {[...new Set(unsupportedEntities)].join(', ')}.
        </p>
      )}
    </div>
  );
}
