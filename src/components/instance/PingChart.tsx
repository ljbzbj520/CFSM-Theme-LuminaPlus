import { t } from "@/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import UplotReact from "uplot-react";
import type uPlot from "uplot";
import { Eye, EyeOff, RefreshCw, SlidersHorizontal } from "lucide-react";
import { usePingRecords } from "@/hooks/useRecords";
import { useNodeMeta, useNodeMetrics, useShowThreeNetDetails } from "@/hooks/useNode";
import { useCarrierNames } from "@/hooks/usePublicConfig";
import { useNodeMultiPingTaskIds } from "@/hooks/usePingOverview";
import { useThemeSettings } from "@/hooks/useThemeSettings";
import { isHomepageMultiPingConfigured, orderTasksByCardLines } from "@/utils/pingTasks";
import { carrierTaskName, disabledCarrierTaskIds, resolveCarrierNames } from "@/services/cfsm/mappers";
import { InstancePanel, InstanceChartLoading } from "./InstancePanel";
import {
  buildChartTooltipHooks,
  colorForSeries,
  createTimeAxisFormatter,
  getAxisColors,
  SPARSE_SERIES_POINTS,
  toChartSeconds,
  useResponsiveChartSize,
  type ChartTooltipState,
} from "./chartShared";
import { ChartTooltip, SwitchToggle } from "./ChartParts";
import { PingLossStrip, type PingLossRow } from "./PingLossStrip";
import {
  cutPeakValues,
  detectTypicalIntervalSeconds,
  downsampleAligned,
  insertMetricGapSentinels,
  smoothByCount,
} from "./chartData";
import { latencyHeatColor, lossHeatColor } from "@/utils/metricTone";
import { historyChartRangeSeconds, historyCoverageLabel } from "@/utils/historyRange";
import {
  bucketPingLoss,
  formatPingTooltipValue,
  resolvePingChartInterval,
  resolvePingSampleCounts,
  type PingLossSample,
} from "@/utils/pingMetrics";
import { usePreferences } from "@/hooks/usePreferences";
import type { PingRecord, PingTaskStats } from "@/types/cfsm";
import type { TimedMetricPoint } from "./chartData";

interface WeightedLatency {
  value: number;
  weight: number;
}

function valueAtWeightedIndex(sorted: WeightedLatency[], index: number) {
  let offset = 0;
  for (const sample of sorted) {
    offset += sample.weight;
    if (index < offset) return sample.value;
  }
  return sorted[sorted.length - 1]?.value ?? null;
}

function percentileFromWeighted(sorted: WeightedLatency[], ratio: number) {
  const total = sorted.reduce((sum, sample) => sum + sample.weight, 0);
  if (total <= 0) return null;
  const index = (total - 1) * ratio;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const lowerValue = valueAtWeightedIndex(sorted, lower);
  const upperValue = valueAtWeightedIndex(sorted, upper);
  if (lowerValue == null || upperValue == null) return null;
  if (lower === upper) return lowerValue;
  const weight = index - lower;
  return lowerValue + (upperValue - lowerValue) * weight;
}

export function summarizePingRecords(records: PingRecord[]) {
  const samples = records.map((record) => ({
    record,
    ...resolvePingSampleCounts(record),
  }));
  const valid = samples
    .filter(({ record, valid: count }) => record.value >= 0 && count > 0)
    .map(({ record, valid: count }) => ({ value: record.value, weight: count }))
    .sort((a, b) => a.value - b.value);
  const total = samples.reduce((sum, sample) => sum + sample.total, 0);
  const lost = samples.reduce((sum, sample) => sum + sample.lost, 0);
  const validCount = valid.reduce((sum, sample) => sum + sample.weight, 0);

  let latest: number | null = null;
  for (let index = samples.length - 1; index >= 0; index -= 1) {
    const { record, valid: count } = samples[index];
    if (record.value >= 0 && count > 0) {
      latest = record.value;
      break;
    }
  }

  return {
    latest,
    avg:
      validCount > 0
        ? valid.reduce((sum, sample) => sum + sample.value * sample.weight, 0) / validCount
        : null,
    min: valid[0]?.value ?? null,
    max: valid[valid.length - 1]?.value ?? null,
    p50: percentileFromWeighted(valid, 0.5),
    p99: percentileFromWeighted(valid, 0.99),
    total,
    lost,
    loss: total > 0 ? (lost / total) * 100 : 0,
  };
}

const EMPTY_PING_STATS: PingTaskStats[] = [];
const MAX_RENDER_POINTS = 160;
// 纵轴槽位与左右内边距：丢包色带靠这三个常量与主图对齐，改一处必须改另一处。
const Y_AXIS_SIZE = 64;
const CHART_PADDING_LEFT = 2;
const CHART_PADDING_RIGHT = 14;
// 1 即关闭平滑(smoothByCount 对 <=1 原样返回);保留常量便于调参,非削峰模式当前不平滑。
const SMOOTH_WINDOW_POINTS = 1;
const SMOOTH_WINDOW_POINTS_PEAK = 13;

const PING_YRANGE_STORAGE_KEY = "cfsm-luminaplus:ping-yrange";

interface StoredYRange {
  min: number | null;
  max: number | null;
}

function readStoredYRange(): StoredYRange {
  try {
    const raw = window.localStorage.getItem(PING_YRANGE_STORAGE_KEY);
    if (!raw) return { min: null, max: null };
    const parsed = JSON.parse(raw);
    return {
      min:
        typeof parsed.min === "number" && Number.isFinite(parsed.min) && parsed.min >= 0
          ? parsed.min
          : null,
      max:
        typeof parsed.max === "number" && Number.isFinite(parsed.max) && parsed.max > 0
          ? parsed.max
          : null,
    };
  } catch {
    return { min: null, max: null };
  }
}

function writeStoredYRange(range: StoredYRange): void {
  try {
    if (range.min == null && range.max == null) {
      window.localStorage.removeItem(PING_YRANGE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(PING_YRANGE_STORAGE_KEY, JSON.stringify(range));
    }
  } catch {
    // 忽略 localStorage 不可用异常
  }
}

export function resolvePingYRange({
  autoMin,
  autoMax,
  customMin,
  customMax,
}: {
  autoMin: number;
  autoMax: number;
  customMin?: number | null;
  customMax?: number | null;
}): [number, number] {
  let min = autoMin;
  let max = autoMax;
  if (max === Number.NEGATIVE_INFINITY || max <= 0) max = 100;
  if (min === Number.POSITIVE_INFINITY) min = 0;

  const delta = max - min;
  // 最小保护跨度：避免一条几乎完全无波动的线（如 125ms~126ms）被过度放大
  const span = Math.max(15, delta);
  // 上下留白缓冲（约占跨度的 15%），且至少留 3ms
  const padding = Math.max(3, span * 0.15);

  // 下限：如果 min 已经较低（<= 25ms），或减去 padding 后接近 0，则下限对齐到 0
  let yMin = min - padding;
  if (min <= 25 || yMin <= 0) {
    yMin = 0;
  } else {
    // 规整到 5 的倍数，让刻度整齐
    yMin = Math.max(0, Math.floor(yMin / 5) * 5);
  }

  // 上限：规整到 5 的倍数
  let yMax = max + Math.max(5, padding);
  yMax = Math.ceil(yMax / 5) * 5;

  if (yMax <= yMin) yMax = yMin + 20;

  // 手动范围优先覆盖：如果设置了最高值或最低值，使用手动设置
  const finalMin = customMin != null ? Math.max(0, customMin) : yMin;
  let finalMax = customMax != null ? Math.max(finalMin + 5, customMax) : yMax;
  if (finalMax <= finalMin) finalMax = finalMin + 20;

  return [finalMin, finalMax];
}

const EMPTY_CARD_ORDER: readonly number[] = [];

export function PingChart({
  uuid,
  hours,
  active = true,
}: {
  uuid: string;
  hours: number;
  active?: boolean;
}) {
  const {
    data,
    isError,
    isFetching,
    isLoading,
    refetch: refetchRecords,
  } = usePingRecords(uuid, hours, active);
  // stats 随 records 同一次请求返回(getPingRecords includeStats),不再单独发起查询。
  const pingStats = data?.stats ?? EMPTY_PING_STATS;
  const { resolvedAppearance } = usePreferences();
  const { w, h, ref: chartSizeRef } = useResponsiveChartSize("wide");
  const [hiddenTasks, setHiddenTasks] = useState<Set<number>>(new Set());
  const [connectNulls, setConnectNulls] = useState(false);
  const [cutPeak, setCutPeak] = useState(false);
  const [showLoss, setShowLoss] = useState(true);
  const [customYRange, setCustomYRange] = useState<StoredYRange>(() => readStoredYRange());
  const [isYRangeOpen, setIsYRangeOpen] = useState(false);
  const [minInput, setMinInput] = useState<string>(() =>
    customYRange.min != null ? String(customYRange.min) : "",
  );
  const [maxInput, setMaxInput] = useState<string>(() =>
    customYRange.max != null ? String(customYRange.max) : "",
  );

  const hasCustomYRange = customYRange.min != null || customYRange.max != null;

  const applyRange = (min: number | null, max: number | null) => {
    const next = { min, max };
    setCustomYRange(next);
    writeStoredYRange(next);
    setMinInput(min != null ? String(min) : "");
    setMaxInput(max != null ? String(max) : "");
  };

  const handleApplyCustom = () => {
    const parsedMin = minInput.trim() !== "" ? Number(minInput.trim()) : null;
    const parsedMax = maxInput.trim() !== "" ? Number(maxInput.trim()) : null;

    const validMin =
      parsedMin != null && Number.isFinite(parsedMin) && parsedMin >= 0 ? parsedMin : null;
    let validMax =
      parsedMax != null && Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : null;

    if (validMin != null && validMax != null && validMax <= validMin) {
      validMax = validMin + 20;
      setMaxInput(String(validMax));
    }

    applyRange(validMin, validMax);
  };
  const [cursorLeft, setCursorLeft] = useState<number | null>(null);
  const chartRef = useRef<uPlot.AlignedData>([[]]);
  // tooltip 的 buildRows 只拿得到点位下标，丢包值走 ref 与图表数据同步。
  const lossRef = useRef<Array<Array<number | null>>>([]);
  const [tooltip, setTooltip] = useState<ChartTooltipState>({
    show: false,
    left: 0,
    top: 0,
    rows: [],
    time: "",
  });
  const isDark = resolvedAppearance === "dark";
  // 线路名以单机自定义名或 `/api/config` 的自定义名为准：历史查询是按 uuid+hours 缓存的，站长改名
  // （或 config 晚于历史返回）不会让那份缓存重算，所以在这里按当前名字重新贴一遍。
  const carrierNames = useCarrierNames();
  // 线路顺序跟这台节点卡片上的多线路顺序走（issue #13：卡片能调顺序，图表原来固定电信、联通、移动）。
  // 口径和卡片同一份（站点设置 → 逐节点换线 → 本机换线）；单线路模式卡片没有顺序，照接口顺序。
  // 颜色仍按位置给，排第一的永远是同一个颜色，默认顺序下和原来一模一样。
  const { serverCarrierNames, enableHomepageMultiPing } = useThemeSettings();
  const showThreeNetDetails = useShowThreeNetDetails();
  const nodeCardTaskIds = useNodeMultiPingTaskIds(uuid);
  const cardOrder =
    enableHomepageMultiPing && showThreeNetDetails && isHomepageMultiPingConfigured(nodeCardTaskIds)
      ? nodeCardTaskIds
      : EMPTY_CARD_ORDER;
  const nodeMeta = useNodeMeta(uuid);
  const resolvedCarrierNames = useMemo(() => {
    const custom = serverCarrierNames?.[uuid];
    if (custom !== undefined) {
      return resolveCarrierNames(custom, carrierNames);
    }
    return resolveCarrierNames(nodeMeta?.carrierNames, carrierNames);
  }, [carrierNames, serverCarrierNames, uuid, nodeMeta?.carrierNames]);
  // 后台刚关掉的线路（探测目标填 0）马上从图上去掉，不等历史里的旧数据过期。看的是节点当前数据，
  // 实时帧每两秒来一次，所以拼成字符串当依赖：关掉的线路没变就不重算图表。
  const liveMetrics = useNodeMetrics(uuid);
  const disabledKey = disabledCarrierTaskIds(liveMetrics?.ping).join(",");
  const tasks = useMemo(() => {
    const disabled = new Set(disabledKey ? disabledKey.split(",").map(Number) : []);
    return orderTasksByCardLines(data?.tasks ?? [], cardOrder)
      .filter((task) => !disabled.has(task.id))
      .map((task) => ({
        ...task,
        name: carrierTaskName(task.id, resolvedCarrierNames),
      }));
  }, [cardOrder, data, disabledKey, resolvedCarrierNames]);
  const taskLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of tasks) {
      const label = task.name || t("ping.taskN", { n: task.id });
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return new Map(
      tasks.map((task) => {
        const baseLabel = task.name || t("ping.taskN", { n: task.id });
        const label = (counts.get(baseLabel) ?? 0) > 1 ? `${baseLabel} #${task.id}` : baseLabel;
        return [task.id, label] as const;
      }),
    );
  }, [tasks]);
  const taskColors = useMemo(
    () => new Map(tasks.map((task, index) => [task.id, colorForSeries(index, tasks.length)] as const)),
    [tasks],
  );
  const taskKeySet = useMemo(() => new Set(tasks.map((task) => String(task.id))), [tasks]);
  const taskKeys = useMemo(() => tasks.map((task) => String(task.id)), [tasks]);
  const taskIndexById = useMemo(
    () => new Map(tasks.map((task, index) => [task.id, index] as const)),
    [tasks],
  );
  const visibleTasks = useMemo(
    () => tasks.filter((task) => !hiddenTasks.has(task.id)),
    [hiddenTasks, tasks],
  );
  const visibleTaskIds = useMemo(
    () => new Set(visibleTasks.map((task) => task.id)),
    [visibleTasks],
  );

  useEffect(() => {
    setHiddenTasks(new Set());
  }, [uuid]);

  useEffect(() => {
    setHiddenTasks((prev) => {
      const validTaskIds = new Set(tasks.map((task) => task.id));
      const next = new Set([...prev].filter((taskId) => validTaskIds.has(taskId)));
      return next.size === prev.size ? prev : next;
    });
  }, [tasks]);

  // 只依赖 data:切换削峰等开关时不重跑解析/排序。
  const sortedRecords = useMemo(
    () =>
      (data?.records ?? [])
        .map((record) => ({
          record,
          time: toChartSeconds(record.time),
        }))
        .filter(({ time }) => time > 0)
        .sort((left, right) => left.time - right.time),
    [data],
  );

  const chartBundle = useMemo(() => {
    if (!data?.records.length || !tasks.length) return null;
    const pointMap = new Map<number, TimedMetricPoint>();
    // 丢包与延迟走各自的聚合口径：延迟保峰、丢包按样本数加权平均，所以在这里单独攒原始样本。
    const lossSamples = new Map<string, PingLossSample[]>(taskKeys.map((key) => [key, []]));
    const taskIntervals = tasks
      .map((task) => task.interval)
      .filter((value): value is number => typeof value === "number" && value > 0);
    const detectedInterval = detectTypicalIntervalSeconds(
      sortedRecords.map(({ time }) => time),
      60,
    );
    const fallbackInterval = resolvePingChartInterval(
      data.intervalSeconds,
      taskIntervals.length > 0 ? Math.min(...taskIntervals) : null,
      detectedInterval,
    );
    const tolerance = Math.min(6, Math.max(0.8, fallbackInterval * 0.25));

    // 升序游标把邻近任务采样合并到同一时间锚点，保持 O(n)。
    let lastAnchor = Number.NEGATIVE_INFINITY;
    for (const { record, time } of sortedRecords) {
      const taskKey = String(record.task_id);
      if (!taskKeySet.has(taskKey)) continue;
      const anchor = time - lastAnchor <= tolerance ? lastAnchor : time;
      if (anchor === time) lastAnchor = time;
      const current = pointMap.get(anchor) ?? { time: anchor };
      // 0 是亚毫秒成功，负值才表示丢包。
      current[taskKey] = record.value >= 0 ? record.value : null;
      pointMap.set(anchor, current);
      // 整点超时(value < 0)与部分丢包(loss 百分比)都由 resolvePingSampleCounts 归一。
      const counts = resolvePingSampleCounts(record);
      lossSamples.get(taskKey)?.push({ time: anchor, lost: counts.lost, total: counts.total });
    }

    let chartPoints = [...pointMap.values()].sort((a, b) => a.time - b.time);
    if (cutPeak && taskKeys.length > 0) {
      chartPoints = cutPeakValues(chartPoints, taskKeys);
    }
    chartPoints = insertMetricGapSentinels(chartPoints, {
      intervals: new Map(
        tasks.map((task) => [
          String(task.id),
          resolvePingChartInterval(data.intervalSeconds, task.interval, fallbackInterval),
        ] as const),
      ),
      defaultInterval: fallbackInterval,
      matchToleranceRatio: 0.25,
    });
    const times = chartPoints.map((point) => point.time);
    // undefined 表示错相采样，null 表示真实断点。
    const perTask = taskKeys.map((taskKey) =>
      chartPoints.map((point) => point[taskKey]),
    );

    const reduced = downsampleAligned(times, perTask, MAX_RENDER_POINTS, !cutPeak);
    const smoothed = smoothByCount(
      reduced.perTask,
      cutPeak ? SMOOTH_WINDOW_POINTS_PEAK : SMOOTH_WINDOW_POINTS,
    );

    // 丢包样本的时刻就是上面的锚点（`times` 里的某一个），查它在降采样里落进了哪一格。
    const sourceIndex = reduced.sourceIndex;
    const indexOfTime = sourceIndex
      ? new Map(times.map((time, index) => [time, sourceIndex[index]] as const))
      : null;
    const resolveLossIndex = indexOfTime ? (time: number) => indexOfTime.get(time) : undefined;

    return {
      data: [reduced.times, ...smoothed] as uPlot.AlignedData,
      // 归到与折线同一套时间格上，色带才能和曲线逐像素对齐。削峰/平滑只作用于延迟，
      // 丢包始终是真实值。
      loss: taskKeys.map((key) =>
        bucketPingLoss(lossSamples.get(key) ?? [], reduced.times, resolveLossIndex),
      ),
    };
  }, [cutPeak, data, sortedRecords, taskKeySet, taskKeys, tasks]);

  const chart = chartBundle?.data ?? null;

  // 只画当前可见的线路，和图例的显示/隐藏联动。
  const lossRows = useMemo<PingLossRow[]>(() => {
    if (!chartBundle) return [];
    return visibleTasks.map((task) => ({
      id: task.id,
      label: taskLabels.get(task.id) ?? t("ping.taskN", { n: task.id }),
      loss: chartBundle.loss[taskIndexById.get(task.id) ?? 0] ?? [],
    }));
  }, [chartBundle, taskIndexById, taskLabels, visibleTasks]);

  useEffect(() => {
    if (chartBundle) {
      chartRef.current = chartBundle.data;
      lossRef.current = chartBundle.loss;
    }
  }, [chartBundle]);

  const requestedXRange = useMemo(() => historyChartRangeSeconds(data), [data]);
  const coverageMeta = useMemo(() => {
    if (!data) return null;
    const taskIntervals = tasks
      .map((task) => task.interval)
      .filter((value) => Number.isFinite(value) && value > 0);
    return {
      rangeStartMs: data.rangeStartMs,
      rangeEndMs: data.rangeEndMs,
      intervalSeconds:
        data.intervalSeconds ??
        (taskIntervals.length > 0 ? Math.min(...taskIntervals) : undefined),
    };
  }, [data, tasks]);
  const coverageLabel = useMemo(() => {
    const times = chart?.[0];
    if (!times?.length) return null;
    return historyCoverageLabel(coverageMeta, times[0], times[times.length - 1]);
  }, [chart, coverageMeta]);
  // 查询超过 1 小时时，后端按后台设置的采样点数返回（「查询超过 1 小时时返回的采样点数」，
  // 可选 60/120/180/240）。点数固定而区间不固定，于是区间越长采样越粗 —— 240 点时 12 小时
  // 约 3 分钟一个、1 天约 6 分钟一个。把实际分辨率写出来，读者才明白为什么同一段短促丢包
  // 在短区间看得到、长区间就没了。
  const samplingLabel = useMemo(() => {
    if (sortedRecords.length < 2) return null;
    const seconds = detectTypicalIntervalSeconds(
      sortedRecords.map(({ time }) => time),
      0,
    );
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    const text =
      seconds >= 60
        ? t("duration.minutes", { n: Number((seconds / 60).toFixed(seconds % 60 === 0 ? 0 : 1)) })
        : t("duration.seconds", { n: Math.round(seconds) });
    return t("ping.interval", { interval: text });
  }, [sortedRecords]);

  // 纵轴动态量程：支持用户手动选择最高值与最低值；未指定部分根据当前可见线路自适应计算。
  const yRange = useMemo<[number | null, number | null]>(() => {
    if (!chart) return [null, null];
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < tasks.length; index += 1) {
      if (!visibleTaskIds.has(tasks[index].id)) continue;
      const series = chart[index + 1] as Array<number | null | undefined> | undefined;
      if (!series) continue;
      for (const value of series) {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          if (value < min) min = value;
          if (value > max) max = value;
        }
      }
    }

    return resolvePingYRange({
      autoMin: min,
      autoMax: max,
      customMin: customYRange.min,
      customMax: customYRange.max,
    });
  }, [chart, customYRange.max, customYRange.min, tasks, visibleTaskIds]);

  const baseOptions = useMemo<Omit<uPlot.Options, "width" | "height"> | null>(() => {
    if (!chart) return null;
    const { grid, text } = getAxisColors(isDark);
    const tooltipHooks = buildChartTooltipHooks({
      dataRef: chartRef,
      rangeHours: hours,
      estimatedWidth: 196,
      setTooltip,
      buildRows: (idx) =>
        visibleTasks
          .map((task) => {
            const taskIndex = taskIndexById.get(task.id) ?? 0;
            const raw = chartRef.current[taskIndex + 1]?.[idx] as number | null | undefined;
            const loss = lossRef.current[taskIndex]?.[idx] ?? null;
            return {
              label: taskLabels.get(task.id) ?? t("ping.taskN", { n: task.id }),
              raw: typeof raw === "number" && Number.isFinite(raw) ? raw : null,
              loss,
              color: taskColors.get(task.id) ?? colorForSeries(taskIndex, tasks.length),
            };
          })
          .sort((a, b) => {
            if (a.raw == null) return b.raw == null ? 0 : 1;
            if (b.raw == null) return -1;
            return b.raw - a.raw;
          })
          .map(({ label, raw, loss, color }) => ({
            label,
            value: formatPingTooltipValue(raw, loss),
            color,
          })),
    });
    return {
      padding: [10, CHART_PADDING_RIGHT, 12, CHART_PADDING_LEFT],
      cursor: { drag: { x: true, y: false } },
      legend: { show: false },
      scales: {
        x: requestedXRange
          ? { time: true, auto: false, range: () => requestedXRange }
          : { time: true },
        y: { auto: false, range: yRange },
      },
      axes: [
        {
          stroke: text,
          grid: { stroke: grid, width: 1 },
          ticks: { stroke: grid },
          size: 36,
          values: createTimeAxisFormatter(hours),
        },
        {
          stroke: text,
          grid: { stroke: grid, width: 1 },
          ticks: { stroke: grid },
          // 64 而非 54：延迟冲到四位数时 "1400 ms" 放不下，uPlot 会从左边把「1」裁掉。
          size: Y_AXIS_SIZE,
          values: (_self, splits) => splits.map((value) => (value === 0 ? "" : `${Math.round(value)} ms`)),
        },
      ],
      series: [
        { label: "time" },
        ...tasks.map((task, index) => ({
          label: taskLabels.get(task.id) ?? t("ping.taskN", { n: task.id }),
          stroke: taskColors.get(task.id) ?? colorForSeries(index, tasks.length),
          width: 1.7,
          spanGaps: connectNulls,
          show: !hiddenTasks.has(task.id),
          points: SPARSE_SERIES_POINTS,
        })),
      ],
      hooks: {
        init: [
          (u) => {
            u.root.setAttribute("role", "img");
            u.root.setAttribute("aria-label", t("ping.chartAria", { n: tasks.length }));
          },
          tooltipHooks.onInit,
        ],
        destroy: [tooltipHooks.onDestroy],
        setCursor: [
          tooltipHooks.onSetCursor,
          // 把游标位置同步给上方的丢包色带，让那根竖线一路贯穿到色带里。
          // 相同像素值时 React 会自行跳过重渲，不必额外节流。
          (u) => {
            const left = u.cursor.left;
            const inside = left != null && left >= 0 && u.cursor.idx != null;
            setCursorLeft(inside ? Math.round(left) : null);
          },
        ],
      },
    };
  }, [chart, connectNulls, hiddenTasks, hours, isDark, requestedXRange, taskColors, taskIndexById, taskLabels, tasks, visibleTasks, yRange]);

  const options = useMemo<uPlot.Options | null>(
    () => (baseOptions ? { ...baseOptions, width: w, height: h } : null),
    [baseOptions, w, h],
  );

  const taskStats = useMemo(() => {
    const grouped = new Map<number, PingRecord[]>();
    // 复用已按时间升序的 sortedRecords,分组后桶内天然有序,免去逐桶重排序和重复 Date.parse。
    for (const { record } of sortedRecords) {
      const bucket = grouped.get(record.task_id);
      if (bucket) bucket.push(record);
      else grouped.set(record.task_id, [record]);
    }

    const serverStats = new Map(
      pingStats
        .filter((stat) => !stat.client || stat.client === uuid)
        .map((stat) => [stat.taskId, stat] as const),
    );

    return tasks.map((task, index) => {
      const records = grouped.get(task.id) ?? [];
      const server = serverStats.get(task.id);
      // server stats 命中时跳过本地全量统计(排序/分位数不便宜)。
      const fallback = server ? null : summarizePingRecords(records);
      const latest = server ? server.latest : fallback?.latest ?? null;
      const avg = server ? server.avg : fallback?.avg ?? null;
      const min = server ? server.min : fallback?.min ?? null;
      const max = server ? server.max : fallback?.max ?? null;
      const p50 = server ? server.p50 : fallback?.p50 ?? null;
      const p99 = server ? server.p99 : fallback?.p99 ?? null;
      const fallbackVolatility =
        p50 != null && p99 != null
          ? Math.max(0, p99 - p50) / Math.min(50, Math.max(10, p50))
          : null;
      const volatility =
        server && Number.isFinite(server.p99P50Ratio)
          ? server.p99P50Ratio
          : fallbackVolatility;
      const total = server?.total ?? fallback?.total ?? 0;
      const lost = server
        ? Math.max(0, server.total - server.valid)
        : fallback?.lost ?? 0;
      const loss = server?.loss ?? (total > 0 ? fallback?.loss ?? 0 : task.loss);
      return {
        ...task,
        latest,
        avg,
        min,
        max,
        p50,
        p99,
        volatility,
        total,
        lost,
        loss,
        color: taskColors.get(task.id) ?? colorForSeries(index, tasks.length),
      };
    });
  }, [pingStats, sortedRecords, taskColors, tasks, uuid]);

  const refetchAll = () => {
    void refetchRecords();
  };

  const toggleTask = (taskId: number) => {
    setHiddenTasks((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const toggleAll = () => {
    setHiddenTasks((prev) => (prev.size === 0 ? new Set(tasks.map((task) => task.id)) : new Set()));
  };

  if (isLoading) {
    return <InstanceChartLoading title={t("ping.chartTitle")} />;
  }

  if (isError && !data?.records.length) {
    return (
      <InstancePanel title={t("ping.chartTitle")}>
        <div className="instance-empty">
          <span>{t("ping.loadFailed")}</span>
          <button
            type="button"
            className="instance-toggle-button"
            onClick={refetchAll}
            disabled={isFetching}
            aria-busy={isFetching}
          >
            {isFetching ? t("common.retrying") : t("common.retry")}
          </button>
        </div>
      </InstancePanel>
    );
  }

  if (!data?.records.length) {
    return (
      <InstancePanel title={t("ping.chartTitle")}>
        <div className="instance-empty">
          <span>{t("ping.empty")}</span>
          <button
            type="button"
            className="instance-toggle-button"
            onClick={refetchAll}
            disabled={isFetching}
            aria-busy={isFetching}
          >
            <RefreshCw size={14} aria-hidden />
            {isFetching ? t("common.refreshing") : t("common.refresh")}
          </button>
        </div>
      </InstancePanel>
    );
  }

  return (
    <InstancePanel
      title={t("ping.chartTitle")}
      className="instance-chart-panel"
      // 覆盖范围、采样间隔和几个开关并进标题行右侧（和「系统资源」同一个写法），
      // 原来说明一行、开关一行，图上面空出一大截（站长 2026-10-15）。
      aside={
        <div className="instance-chart-headmeta">
          {(coverageLabel || samplingLabel) && (
            <div className="instance-chart-meta" aria-label={t("chart.rangeLabel")}>
              {coverageLabel && <span><strong>{coverageLabel}</strong></span>}
              {samplingLabel && <span>{samplingLabel}</span>}
            </div>
          )}
          <SwitchToggle
            label={t("ping.lossStrip")}
            active={showLoss}
            onToggle={() => setShowLoss((value) => !value)}
            title={t("ping.lossStripTitle")}
          />
          <SwitchToggle
            label={t("ping.cutPeak")}
            active={cutPeak}
            onToggle={() => setCutPeak((value) => !value)}
            title={t("ping.cutPeakTitle")}
          />
          <SwitchToggle
            label={t("chart.connectGaps")}
            active={connectNulls}
            onToggle={() => setConnectNulls((value) => !value)}
            title={t("ping.connectGapsTitle")}
          />
          <button
            type="button"
            className="instance-toggle-button"
            data-active={hasCustomYRange ? "true" : isYRangeOpen ? "true" : "false"}
            onClick={() => setIsYRangeOpen((prev) => !prev)}
            title="手动设置纵坐标最高值和最低值，防止突发尖峰压扁曲线"
          >
            <SlidersHorizontal size={14} aria-hidden />
            {hasCustomYRange
              ? `量程: ${customYRange.min ?? 0}~${customYRange.max ?? "自动"}ms`
              : "纵轴量程"}
          </button>
          <button type="button" className="instance-toggle-button" onClick={toggleAll}>
            {hiddenTasks.size === 0 ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
            {hiddenTasks.size === 0 ? t("ping.hideAll") : t("ping.showAll")}
          </button>
          <button
            type="button"
            className="instance-toggle-button"
            onClick={refetchAll}
            disabled={isFetching}
            aria-busy={isFetching}
          >
            <RefreshCw size={14} aria-hidden />
            {isFetching ? t("common.refreshing") : isError ? t("ping.refreshFailed") : t("common.refresh")}
          </button>
        </div>
      }
    >
      {isYRangeOpen && (
        <div className="instance-yrange-panel">
          <div className="instance-yrange-row">
            <span className="instance-yrange-title">快速上限：</span>
            <div className="instance-yrange-presets">
              <button
                type="button"
                className={`instance-yrange-chip ${!hasCustomYRange ? "is-active" : ""}`}
                onClick={() => applyRange(null, null)}
              >
                自动
              </button>
              {[30, 50, 100, 150, 200, 300, 500].map((presetMax) => {
                const active = customYRange.min === 0 && customYRange.max === presetMax;
                return (
                  <button
                    key={presetMax}
                    type="button"
                    className={`instance-yrange-chip ${active ? "is-active" : ""}`}
                    onClick={() => applyRange(0, presetMax)}
                  >
                    {presetMax} ms
                  </button>
                );
              })}
            </div>
          </div>

          <div className="instance-yrange-row instance-yrange-custom-row">
            <span className="instance-yrange-title">精确范围：</span>
            <div className="instance-yrange-inputs">
              <label className="instance-yrange-field">
                <span className="instance-yrange-field-desc">最低</span>
                <input
                  type="number"
                  min={0}
                  placeholder="0 (自动)"
                  value={minInput}
                  onChange={(e) => setMinInput(e.target.value)}
                  className="instance-yrange-input"
                />
                <span className="instance-yrange-unit">ms</span>
              </label>
              <span className="instance-yrange-sep">至</span>
              <label className="instance-yrange-field">
                <span className="instance-yrange-field-desc">最高</span>
                <input
                  type="number"
                  min={1}
                  placeholder="自动"
                  value={maxInput}
                  onChange={(e) => setMaxInput(e.target.value)}
                  className="instance-yrange-input"
                />
                <span className="instance-yrange-unit">ms</span>
              </label>
              <button
                type="button"
                className="instance-yrange-btn is-primary"
                onClick={handleApplyCustom}
              >
                确定
              </button>
              {hasCustomYRange && (
                <button
                  type="button"
                  className="instance-yrange-btn is-reset"
                  onClick={() => applyRange(null, null)}
                >
                  恢复自动
                </button>
              )}
            </div>
          </div>
          <p className="instance-yrange-tip">
            💡 手动限制最高值（如 100 ms）后，超出上限的高毛刺将被顶部截断，日常 30~50 ms 的轻微波动将被放大展示。
          </p>
        </div>
      )}
      <div className="instance-ping-tasks">
        {taskStats.map((task) => {
          const visible = !hiddenTasks.has(task.id);
          return (
            <button
              key={task.id}
              type="button"
              className="instance-ping-task"
              data-visible={visible ? "true" : "false"}
              aria-pressed={visible}
              onClick={() => toggleTask(task.id)}
              style={{ borderColor: visible ? task.color : "var(--border-subtle)" }}
              title={[
                taskLabels.get(task.id) ?? t("ping.taskN", { n: task.id }),
                t("ping.taskStats1", {
                  latest: task.latest != null ? `${task.latest.toFixed(1)} ms` : "—",
                  avg: task.avg != null ? `${task.avg.toFixed(1)} ms` : "—",
                  loss: task.loss.toFixed(1),
                }),
                t("ping.taskStats2", {
                  p99: task.p99 != null ? `${task.p99.toFixed(0)} ms` : "—",
                  jitter: task.volatility != null ? task.volatility.toFixed(2) : "—",
                }),
                t("ping.taskStats3", {
                  min: task.min != null ? `${task.min.toFixed(0)} ms` : "—",
                  max: task.max != null ? `${task.max.toFixed(0)} ms` : "—",
                  total: task.total ?? 0,
                  interval: task.interval,
                }),
              ].join("\n")}
            >
              <span className="instance-ping-task-dot" style={{ background: task.color }} aria-hidden />
              <span className="instance-ping-task-name">{taskLabels.get(task.id) ?? t("ping.taskN", { n: task.id })}</span>
              <span
                className="instance-ping-task-primary"
                style={{
                  color:
                    task.latest != null
                      ? latencyHeatColor(task.latest)
                      : "var(--text-tertiary)",
                }}
              >
                {task.latest != null ? `${task.latest.toFixed(1)} ms` : "—"}
              </span>
              <span
                className="instance-ping-task-loss"
                style={{ color: lossHeatColor(task.loss) }}
              >
                {task.loss.toFixed(1)}%
              </span>
            </button>
          );
        })}
      </div>

      {showLoss && chart && lossRows.length > 0 && (
        <PingLossStrip
          times={chart[0] as number[]}
          xRange={requestedXRange}
          rows={lossRows}
          chartWidth={w}
          gutter={Y_AXIS_SIZE + CHART_PADDING_LEFT}
          rightPad={CHART_PADDING_RIGHT}
          isDark={isDark}
          fillEnd={liveMetrics?.online !== false}
          cursorLeft={cursorLeft}
        />
      )}

      <div ref={chartSizeRef} className="instance-uplot-wrap is-large">
        {chart && options && visibleTasks.length > 0 ? (
          <>
            <UplotReact
              key={`${uuid}-${hours}-${cutPeak ? "smooth" : "raw"}-${connectNulls ? "span" : "gap"}-${yRange[0]}-${yRange[1]}-${Array.from(hiddenTasks).sort().join(",")}`}
              options={options}
              data={chart}
            />
            <ChartTooltip tooltip={tooltip} />
          </>
        ) : (
          <div className="instance-empty">{t("ping.allHidden")}</div>
        )}
      </div>
    </InstancePanel>
  );
}
