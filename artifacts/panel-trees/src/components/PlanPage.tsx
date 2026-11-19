import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'wouter';
import { FileUp, MapPinned, Move, Table2 } from 'lucide-react';
import { parseDxfAsync } from 'dxf-render';
import { useQueryClient } from '@tanstack/react-query';
import {
  type Point,
  getGetPlanDxfQueryKey,
  getGetPlanQueryKey,
  getListNodesQueryKey,
  getListPointsQueryKey,
  useGetPlan,
  useGetPlanDxf,
  useListPoints,
  useUpdatePoint,
  useUploadPlan,
} from '@workspace/api-client-react';
import { Badge } from '@workspace/electrotrees-ds/components/ui/badge';
import { Button } from '@workspace/electrotrees-ds/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@workspace/electrotrees-ds/components/ui/card';
import { Input } from '@workspace/electrotrees-ds/components/ui/input';
import { Label } from '@workspace/electrotrees-ds/components/ui/label';
import { toast } from '@workspace/electrotrees-ds/hooks/use-toast';
import { cn } from '@workspace/electrotrees-ds/lib/utils';
import { DxfPlanCanvas } from './DxfPlanCanvas';

const MAX_DXF_BYTES = 20 * 1024 * 1024;

function displayFileSize(bytes: number | null) {
  if (bytes === null) return '—';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

export default function PlanPage() {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const plan = useGetPlan();
  const planContent = useGetPlanDxf({
    query: {
      enabled: plan.data?.hasPlan === true,
      queryKey: getGetPlanDxfQueryKey(),
    },
  });
  const pointsQuery = useListPoints();
  const uploadPlan = useUploadPlan();
  const updatePoint = useUpdatePoint();
  const points = pointsQuery.data ?? [];
  const [selectedPointId, setSelectedPointId] = useState<number | null>(null);
  const [draftX, setDraftX] = useState('');
  const [draftY, setDraftY] = useState('');
  const [coordinateError, setCoordinateError] = useState<string | null>(null);
  const [isReadingFile, setIsReadingFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);

  const selectedPoint = useMemo(
    () => points.find((point) => point.pointId === selectedPointId) ?? null,
    [points, selectedPointId],
  );

  useEffect(() => {
    if (!selectedPoint && points.length > 0) {
      setSelectedPointId(points[0].pointId);
    }
  }, [points, selectedPoint]);

  useEffect(() => {
    setDraftX(selectedPoint ? String(selectedPoint.pointCoordX) : '');
    setDraftY(selectedPoint ? String(selectedPoint.pointCoordY) : '');
    setCoordinateError(null);
  }, [selectedPoint?.pointId, selectedPoint?.pointCoordX, selectedPoint?.pointCoordY]);

  const persistPointCoordinates = (pointId: number, pointCoordX: number, pointCoordY: number) => {
    const current = points.find((point) => point.pointId === pointId);
    if (!current) return;
    if (
      Math.abs(current.pointCoordX - pointCoordX) < 0.0000001 &&
      Math.abs(current.pointCoordY - pointCoordY) < 0.0000001
    ) {
      return;
    }

    const pointsKey = getListPointsQueryKey();
    queryClient.setQueryData<Point[]>(pointsKey, (cached) =>
      cached?.map((point) =>
        point.pointId === pointId ? { ...point, pointCoordX, pointCoordY } : point,
      ),
    );

    updatePoint.mutate(
      { id: pointId, data: { pointCoordX, pointCoordY } },
      {
        onSuccess: (updatedPoint) => {
          queryClient.setQueryData<Point[]>(pointsKey, (cached) =>
            cached?.map((point) => point.pointId === pointId ? updatedPoint : point),
          );
          queryClient.invalidateQueries({ queryKey: getListNodesQueryKey() });
          queryClient.invalidateQueries({
            predicate: (query) => {
              const key = query.queryKey[0];
              return typeof key === 'string' && key.startsWith('/api/branches/') && key.endsWith('/trace');
            },
          });
          toast({
            title: `Координаты P${pointId} сохранены`,
            description: `X ${updatedPoint.pointCoordX} · Y ${updatedPoint.pointCoordY}`,
          });
        },
        onError: () => {
          queryClient.invalidateQueries({ queryKey: pointsKey });
          toast({
            title: 'Не удалось сохранить координаты',
            description: 'Проверьте соединение с API и повторите попытку.',
            variant: 'destructive',
          });
        },
      },
    );
  };

  const handleFileSelection = async (file?: File) => {
    if (!file) return;
    setFileError(null);

    if (!file.name.toLowerCase().endsWith('.dxf')) {
      setFileError('Выберите файл с расширением .dxf.');
      return;
    }
    if (file.size > MAX_DXF_BYTES) {
      setFileError('Размер файла превышает 20 МБ.');
      return;
    }
    if (plan.data?.hasPlan && !window.confirm(
      'Заменить план для всей текущей базы? Координатные точки сохранятся, изменится только чертёж.',
    )) {
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    setIsReadingFile(true);
    try {
      const content = await file.text();
      const parsed = await parseDxfAsync(content);
      if (!parsed.entities?.length) {
        throw new Error('В чертеже нет объектов для отображения.');
      }
      uploadPlan.mutate(
        { data: { fileName: file.name, content } },
        {
          onSuccess: (metadata) => {
            queryClient.setQueryData(getGetPlanQueryKey(), metadata);
            queryClient.invalidateQueries({ queryKey: getGetPlanDxfQueryKey() });
            toast({
              title: 'Графический план сохранён',
              description: `${metadata.fileName} · ${displayFileSize(metadata.sizeBytes)}`,
            });
          },
          onError: () => {
            setFileError('Не удалось сохранить DXF в SQLite. Проверьте размер файла и попробуйте ещё раз.');
          },
        },
      );
    } catch (error) {
      setFileError(
        error instanceof Error
          ? error.message
          : 'Не удалось прочитать DXF. Проверьте файл и попробуйте ещё раз.',
      );
    } finally {
      setIsReadingFile(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleCoordinateSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedPoint) return;
    const pointCoordX = Number(draftX);
    const pointCoordY = Number(draftY);
    if (
      draftX.trim() === '' ||
      draftY.trim() === '' ||
      !Number.isFinite(pointCoordX) ||
      !Number.isFinite(pointCoordY)
    ) {
      setCoordinateError('Введите корректные числовые координаты.');
      return;
    }
    setCoordinateError(null);
    persistPointCoordinates(selectedPoint.pointId, pointCoordX, pointCoordY);
  };

  const isBusy = isReadingFile || uploadPlan.isPending;
  const coordinateDraftValid =
    draftX.trim() !== '' &&
    draftY.trim() !== '' &&
    Number.isFinite(Number(draftX)) &&
    Number.isFinite(Number(draftY));
  const openFilePicker = () => fileInputRef.current?.click();

  return (
    <div className="mx-auto max-w-[1500px]">
      <div className="mb-7 flex flex-col justify-between gap-4 md:flex-row md:items-end">
        <div>
          <p className="mb-2 font-mono text-[10px] uppercase tracking-[0.26em] text-primary">
            geometry layer / drawing plan
          </p>
          <h1 className="text-2xl font-semibold tracking-tight md:text-3xl">Графический план</h1>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
            Откройте DXF-чертёж и перемещайте координатные точки прямо на плане. Изменения применяются
            также к связанным узлам и трассам.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" data-testid="link-points-table">
            <Link href="/points">
              <Table2 className="size-4" />
              Таблица точек
            </Link>
          </Button>
          <Button onClick={openFilePicker} disabled={isBusy} data-testid="button-upload-dxf">
            <FileUp className="size-4" />
            {isBusy ? 'Чтение DXF…' : plan.data?.hasPlan ? 'Заменить план' : 'Загрузить DXF'}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".dxf,application/dxf,application/x-dxf"
            className="sr-only"
            onChange={(event) => void handleFileSelection(event.target.files?.[0])}
            data-testid="input-dxf-file"
            aria-label="Выберите DXF-файл"
          />
        </div>
      </div>

      {fileError && (
        <div
          className="mb-4 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive"
          role="alert"
          data-testid="status-plan-upload-error"
        >
          {fileError}
        </div>
      )}

      {plan.isLoading ? (
        <Card>
          <CardContent className="p-6 text-sm text-muted-foreground">Загрузка сведений о плане…</CardContent>
        </Card>
      ) : plan.isError ? (
        <Card>
          <CardContent className="p-6 text-sm text-destructive" role="alert">
            Не удалось загрузить сведения о плане. Проверьте подключение к API.
          </CardContent>
        </Card>
      ) : !plan.data?.hasPlan ? (
        <Card className="border-dashed border-primary/40 bg-card/80">
          <CardContent className="flex flex-col items-center gap-4 px-6 py-12 text-center">
            <span className="grid size-12 place-items-center rounded-md border border-primary/30 bg-primary/10 text-primary">
              <MapPinned className="size-6" />
            </span>
            <div>
              <h2 className="font-semibold">План для этой базы ещё не загружен</h2>
              <p className="mt-2 max-w-xl text-sm text-muted-foreground">
                Загрузите текстовый DXF-чертёж. Он будет храниться в текущей SQLite-базе и станет
                общим планом для всех ветвей.
              </p>
            </div>
            <Button onClick={openFilePicker} disabled={isBusy} data-testid="button-upload-first-dxf">
              <FileUp className="size-4" />
              Выбрать DXF-файл
            </Button>
          </CardContent>
        </Card>
      ) : planContent.isLoading || pointsQuery.isLoading ? (
        <Card>
          <CardContent className="p-6 text-sm text-muted-foreground">Загрузка чертежа и координат…</CardContent>
        </Card>
      ) : planContent.isError || pointsQuery.isError ? (
        <Card>
          <CardContent className="p-6 text-sm text-destructive" role="alert">
            Не удалось загрузить чертёж или список координат. Повторите загрузку страницы.
          </CardContent>
        </Card>
      ) : planContent.data ? (
        <>
          <Card className="mb-5 border-border/80 bg-card/80">
            <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle className="text-base">План текущей базы</CardTitle>
                <CardDescription className="mt-1">
                  {plan.data.fileName} · {displayFileSize(plan.data.sizeBytes)}
                  {plan.data.uploadedAt
                    ? ` · загружен ${new Date(plan.data.uploadedAt).toLocaleString()}`
                    : ''}
                </CardDescription>
              </div>
              <div className="flex items-center gap-2">
                <Badge variant="outline" data-testid="status-point-count">
                  {points.length} точек
                </Badge>
                <Badge variant="outline">ASCII DXF</Badge>
              </div>
            </CardHeader>
            <CardContent className="pt-0">
              <p className="text-xs text-muted-foreground">
                Колесо мыши меняет масштаб, перетаскивание пустого места перемещает план. Чтобы
                переставить точку, перетащите её маркер или задайте координаты в панели справа.
              </p>
            </CardContent>
          </Card>

          <div className="grid gap-5 2xl:grid-cols-[minmax(0,1fr)_320px]">
            <DxfPlanCanvas
              content={planContent.data.content}
              points={points}
              selectedPointId={selectedPointId}
              savingPointId={updatePoint.isPending ? updatePoint.variables?.id ?? null : null}
              onSelectPoint={setSelectedPointId}
              onPointDrop={persistPointCoordinates}
            />

            <Card className="border-border/80 bg-card/80">
              <CardHeader>
                <CardTitle className="text-base">Координатные точки</CardTitle>
                <CardDescription className="mt-1">
                  Выберите точку в списке или на чертеже.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {points.length === 0 ? (
                  <p className="rounded-md border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">
                    Точек пока нет. Сначала добавьте их в таблице координат.
                  </p>
                ) : (
                  <div className="max-h-64 space-y-1 overflow-y-auto pr-1" data-testid="list-plan-points">
                    {points.map((point) => (
                      <button
                        key={point.pointId}
                        type="button"
                        className={cn(
                          'flex w-full items-center justify-between gap-3 rounded-md border px-3 py-2 text-left transition-colors',
                          selectedPointId === point.pointId
                            ? 'border-primary/50 bg-primary/10'
                            : 'border-transparent hover:border-border hover:bg-muted/40',
                        )}
                        onClick={() => setSelectedPointId(point.pointId)}
                        data-testid={`button-select-plan-point-${point.pointId}`}
                      >
                        <span className="font-mono text-sm text-primary">P{point.pointId}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {point.pointCoordX}, {point.pointCoordY}
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                {selectedPoint && (
                  <form className="space-y-3 border-t border-border/70 pt-4" onSubmit={handleCoordinateSubmit}>
                    <p className="text-sm font-medium">Редактировать P{selectedPoint.pointId}</p>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-2">
                        <Label htmlFor="plan-point-x">Координата X</Label>
                        <Input
                          id="plan-point-x"
                          type="number"
                          step="0.001"
                          value={draftX}
                          onChange={(event) => {
                            setDraftX(event.target.value);
                            setCoordinateError(null);
                          }}
                          data-testid="input-plan-point-x"
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="plan-point-y">Координата Y</Label>
                        <Input
                          id="plan-point-y"
                          type="number"
                          step="0.001"
                          value={draftY}
                          onChange={(event) => {
                            setDraftY(event.target.value);
                            setCoordinateError(null);
                          }}
                          data-testid="input-plan-point-y"
                        />
                      </div>
                    </div>
                    <Button
                      type="submit"
                      className="w-full"
                      disabled={updatePoint.isPending || !coordinateDraftValid}
                      data-testid="button-save-plan-point"
                    >
                      {updatePoint.isPending ? 'Сохранение…' : 'Сохранить координаты'}
                    </Button>
                    {coordinateError && (
                      <p className="text-sm text-destructive" role="alert">
                        {coordinateError}
                      </p>
                    )}
                  </form>
                )}
              </CardContent>
            </Card>
          </div>
        </>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Move className="size-3.5" />
        <span>Текстовый ASCII DXF до 20 МБ.</span>
        <span>Бинарный DXF пока не поддерживается — сохраните файл как ASCII DXF.</span>
      </div>
    </div>
  );
}
