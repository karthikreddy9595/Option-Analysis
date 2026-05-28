import { useEffect, useState, useRef, useMemo, useCallback } from "react"
import { toast } from "sonner"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Separator } from "@/components/ui/separator"
import { Badge } from "@/components/ui/badge"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  simulationApi,
  type OptionChainRow,
  type SimulationResult,
} from "@/api/simulation"
import { request } from "@/api/client"
import { createChart, ColorType, type IChartApi } from "lightweight-charts"
// @ts-expect-error v5 runtime export
import { LineSeries } from "lightweight-charts"

interface UnderlyingMeta {
  security_id: number
  exchange_segment: string
  instrument: string
  strike_step: number
  lot_size?: number
}

// Open position (leg that is still active)
interface OpenLeg {
  id: string
  strike_price: number
  option_type: "CE" | "PE"
  action: "BUY" | "SELL"
  lots: number
  entry_price: number
  entry_timestamp: string
}

// Closed position (leg that has been squared off)
interface ClosedPosition {
  id: string
  strike_price: number
  option_type: "CE" | "PE"
  action: "BUY" | "SELL"
  lots: number
  entry_price: number
  entry_timestamp: string
  exit_price: number
  exit_timestamp: string
  realized_pnl: number
}

// For undo functionality
interface HistoryEntry {
  type: "open" | "close" | "add"
  leg?: OpenLeg
  closedPosition?: ClosedPosition
  previousOpenLegs: OpenLeg[]
  previousClosedPositions: ClosedPosition[]
}

const INTERVALS = [
  { value: "1", label: "1 min" },
  { value: "5", label: "5 min" },
  { value: "15", label: "15 min" },
]

function generateId(): string {
  return Math.random().toString(36).substring(2, 9)
}

function fmt(n: number | null | undefined, d = 2) {
  if (n == null) return "-"
  return n.toLocaleString("en-IN", {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  })
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  return date.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  })
}

function formatDateTime(iso: string): string {
  const date = new Date(iso)
  return (
    date.toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
    }) +
    " " +
    date.toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    })
  )
}

function toChartTime(iso: string): number {
  const utc = iso.endsWith("Z") ? iso : iso + "Z"
  return Math.floor(new Date(utc).getTime() / 1000)
}

function LineChart({
  data,
  color,
  title,
  height = 300,
  valueKey,
}: {
  data: { timestamp: string; [k: string]: any }[]
  color: string
  title: string
  height?: number
  valueKey: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)

  useEffect(() => {
    if (!ref.current || data.length === 0) return
    if (chartRef.current) {
      chartRef.current.remove()
      chartRef.current = null
    }

    const chart = createChart(ref.current, {
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: "#9ca3af",
        fontSize: 12,
      },
      grid: {
        vertLines: { color: "rgba(255,255,255,0.04)" },
        horzLines: { color: "rgba(255,255,255,0.04)" },
      },
      rightPriceScale: { borderColor: "rgba(255,255,255,0.1)" },
      timeScale: {
        borderColor: "rgba(255,255,255,0.1)",
        timeVisible: true,
        secondsVisible: false,
      },
      crosshair: {
        horzLine: { labelBackgroundColor: "#374151" },
        vertLine: { labelBackgroundColor: "#374151" },
      },
    })
    chartRef.current = chart

    const series = chart.addSeries(LineSeries, {
      color,
      lineWidth: 2,
      title,
      priceLineVisible: false,
      lastValueVisible: true,
    })
    series.setData(
      data.map((d) => ({
        time: toChartTime(d.timestamp) as any,
        value: d[valueKey],
      }))
    )
    chart.timeScale().fitContent()

    const ro = new ResizeObserver((entries) => {
      for (const e of entries)
        chart.applyOptions({
          width: e.contentRect.width,
          height: e.contentRect.height,
        })
    })
    ro.observe(ref.current)
    return () => {
      ro.disconnect()
      chart.remove()
      chartRef.current = null
    }
  }, [data, color, title, valueKey])

  return <div ref={ref} style={{ height }} className="w-full" />
}

// Enhanced Payoff Chart with spot line, breakevens, max profit/loss
interface PayoffAnalysis {
  maxProfit: number
  maxLoss: number
  breakevens: number[]
  riskReward: number | null
  isUnlimitedProfit: boolean
  isUnlimitedLoss: boolean
}

function calculatePayoffAnalysis(
  legs: OpenLeg[],
  lotSize: number,
  spotRange: { start: number; end: number; step: number }
): PayoffAnalysis {
  if (legs.length === 0) {
    return {
      maxProfit: 0,
      maxLoss: 0,
      breakevens: [],
      riskReward: null,
      isUnlimitedProfit: false,
      isUnlimitedLoss: false,
    }
  }

  const payoffs: number[] = []
  const spotPrices: number[] = []
  let prevPayoff: number | null = null
  const breakevens: number[] = []

  for (let s = spotRange.start; s <= spotRange.end; s += spotRange.step) {
    let payoff = 0

    for (const leg of legs) {
      const quantity = leg.lots * lotSize
      const entryPrice = leg.entry_price || 0

      if (leg.option_type === "CE") {
        const intrinsic = Math.max(0, s - leg.strike_price)
        if (leg.action === "BUY") {
          payoff += (intrinsic - entryPrice) * quantity
        } else {
          payoff += (entryPrice - intrinsic) * quantity
        }
      } else {
        const intrinsic = Math.max(0, leg.strike_price - s)
        if (leg.action === "BUY") {
          payoff += (intrinsic - entryPrice) * quantity
        } else {
          payoff += (entryPrice - intrinsic) * quantity
        }
      }
    }

    // Check for breakeven (sign change)
    if (prevPayoff !== null && prevPayoff * payoff < 0) {
      // Linear interpolation to find exact breakeven
      const prevSpot = s - spotRange.step
      const be = prevSpot + (spotRange.step * Math.abs(prevPayoff)) / (Math.abs(prevPayoff) + Math.abs(payoff))
      breakevens.push(Math.round(be * 100) / 100)
    }

    payoffs.push(payoff)
    spotPrices.push(s)
    prevPayoff = payoff
  }

  const maxProfit = Math.max(...payoffs)
  const maxLoss = Math.min(...payoffs)

  // Check if unlimited by comparing slope at edges
  // If payoff is still increasing/decreasing at the edges, it's unlimited
  const firstPayoff = payoffs[0]
  const secondPayoff = payoffs[1]
  const lastPayoff = payoffs[payoffs.length - 1]
  const secondLastPayoff = payoffs[payoffs.length - 2]

  // Unlimited profit: payoff keeps increasing at high or low spot
  const isUnlimitedProfit =
    (lastPayoff > secondLastPayoff + 0.01 && lastPayoff > 0) ||
    (firstPayoff > secondPayoff + 0.01 && firstPayoff > 0)

  // Unlimited loss: payoff keeps decreasing at high or low spot
  const isUnlimitedLoss =
    (lastPayoff < secondLastPayoff - 0.01 && lastPayoff < 0) ||
    (firstPayoff < secondPayoff - 0.01 && firstPayoff < 0)

  const riskReward =
    maxLoss < 0 && maxProfit > 0 ? Math.abs(maxProfit / maxLoss) : null

  return {
    maxProfit,
    maxLoss,
    breakevens,
    riskReward,
    isUnlimitedProfit,
    isUnlimitedLoss,
  }
}

function PayoffChart({
  legs,
  spot,
  lotSize,
  height = 200,
}: {
  legs: OpenLeg[]
  spot: number | null
  lotSize: number
  height?: number
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const chartContainerRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const [spotLinePosition, setSpotLinePosition] = useState<number | null>(null)

  const { payoffData, spotRange } = useMemo(() => {
    if (!spot || legs.length === 0) return { payoffData: [], spotRange: null }

    const strikes = legs.map((l) => l.strike_price)
    const minStrike = Math.min(...strikes)
    const maxStrike = Math.max(...strikes)
    const range = maxStrike - minStrike || spot * 0.1
    const startSpot = Math.max(0, minStrike - range * 0.5)
    const endSpot = maxStrike + range * 0.5
    const step = (endSpot - startSpot) / 100

    const data: { time: number; value: number }[] = []

    for (let s = startSpot; s <= endSpot; s += step) {
      let payoff = 0

      for (const leg of legs) {
        const quantity = leg.lots * lotSize
        const entryPrice = leg.entry_price || 0

        if (leg.option_type === "CE") {
          const intrinsic = Math.max(0, s - leg.strike_price)
          if (leg.action === "BUY") {
            payoff += (intrinsic - entryPrice) * quantity
          } else {
            payoff += (entryPrice - intrinsic) * quantity
          }
        } else {
          const intrinsic = Math.max(0, leg.strike_price - s)
          if (leg.action === "BUY") {
            payoff += (intrinsic - entryPrice) * quantity
          } else {
            payoff += (entryPrice - intrinsic) * quantity
          }
        }
      }

      data.push({ time: Math.round(s) as any, value: Math.round(payoff) })
    }

    return { payoffData: data, spotRange: { start: startSpot, end: endSpot, step } }
  }, [legs, spot, lotSize])

  const analysis = useMemo(() => {
    if (!spotRange) return null
    return calculatePayoffAnalysis(legs, lotSize, spotRange)
  }, [legs, lotSize, spotRange])

  useEffect(() => {
    if (!chartContainerRef.current || payoffData.length === 0) return
    if (chartRef.current) {
      chartRef.current.remove()
      chartRef.current = null
    }

    const chart = createChart(chartContainerRef.current, {
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: "#9ca3af",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: "rgba(255,255,255,0.04)" },
        horzLines: { color: "rgba(255,255,255,0.04)" },
      },
      rightPriceScale: { borderColor: "rgba(255,255,255,0.1)" },
      timeScale: {
        borderColor: "rgba(255,255,255,0.1)",
        tickMarkFormatter: (time: number) => String(time),
      },
      crosshair: {
        horzLine: { labelBackgroundColor: "#374151" },
        vertLine: { labelBackgroundColor: "#374151" },
      },
    })
    chartRef.current = chart

    const series = chart.addSeries(LineSeries, {
      color: "#3b82f6",
      lineWidth: 2,
      title: "P&L",
      priceLineVisible: false,
      lastValueVisible: false,
    })
    series.setData(payoffData)

    // Add zero line (breakeven reference)
    series.createPriceLine({
      price: 0,
      color: "rgba(255,255,255,0.3)",
      lineWidth: 1,
      lineStyle: 2,
      axisLabelVisible: true,
      title: "Breakeven",
    })

    chart.timeScale().fitContent()

    // Update spot line position when chart is ready
    const updateSpotLine = () => {
      if (spot && chartRef.current) {
        const timeScale = chartRef.current.timeScale()
        const coordinate = timeScale.timeToCoordinate(Math.round(spot) as any)
        if (coordinate !== null) {
          setSpotLinePosition(coordinate)
        }
      }
    }

    // Update on visible range change
    chart.timeScale().subscribeVisibleLogicalRangeChange(updateSpotLine)
    updateSpotLine()

    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        chart.applyOptions({
          width: e.contentRect.width,
          height: e.contentRect.height,
        })
        updateSpotLine()
      }
    })
    ro.observe(chartContainerRef.current)
    return () => {
      ro.disconnect()
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(updateSpotLine)
      chart.remove()
      chartRef.current = null
    }
  }, [payoffData, spot])

  if (legs.length === 0) {
    return (
      <div
        className="flex items-center justify-center text-xs text-muted-foreground"
        style={{ height }}
      >
        Add legs to see payoff diagram
      </div>
    )
  }

  return (
    <div ref={containerRef}>
      {/* Analysis Stats */}
      {analysis && (
        <div className="mb-2 grid grid-cols-2 gap-2 text-xs">
          <div className="rounded border p-1.5">
            <span className="text-muted-foreground">Max Profit: </span>
            <span className={`font-medium ${analysis.maxProfit >= 0 ? "text-green-500" : "text-red-500"}`}>
              {analysis.isUnlimitedProfit ? "Unlimited" : `₹${fmt(analysis.maxProfit, 0)}`}
            </span>
          </div>
          <div className="rounded border p-1.5">
            <span className="text-muted-foreground">Max Loss: </span>
            <span className={`font-medium ${analysis.maxLoss >= 0 ? "text-green-500" : "text-red-500"}`}>
              {analysis.isUnlimitedLoss ? "Unlimited" : `₹${fmt(analysis.maxLoss, 0)}`}
            </span>
          </div>
          <div className="rounded border p-1.5">
            <span className="text-muted-foreground">R:R Ratio: </span>
            <span className="font-medium">
              {analysis.riskReward ? `1:${fmt(analysis.riskReward, 2)}` : "N/A"}
            </span>
          </div>
          <div className="rounded border p-1.5">
            <span className="text-muted-foreground">Breakeven: </span>
            <span className="font-medium">
              {analysis.breakevens.length > 0
                ? analysis.breakevens.map((b) => fmt(b, 0)).join(", ")
                : "N/A"}
            </span>
          </div>
        </div>
      )}
      {/* Chart with spot vertical line overlay */}
      <div className="relative" style={{ height }}>
        <div ref={chartContainerRef} className="h-full w-full" />
        {/* Vertical spot line overlay */}
        {spot && spotLinePosition !== null && spotLinePosition > 0 && (
          <div
            className="pointer-events-none absolute top-0 bottom-8 flex flex-col items-center"
            style={{ left: spotLinePosition }}
          >
            <div className="h-full w-px border-l-2 border-dashed border-yellow-500 opacity-80" />
            <div className="absolute -top-1 rounded bg-yellow-500 px-1 py-0.5 text-[10px] font-medium text-black">
              {fmt(spot, 0)}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function Metric({
  label,
  value,
  sub,
  className,
}: {
  label: string
  value: string
  sub?: string
  className?: string
}) {
  return (
    <div className={`flex flex-col gap-0.5 ${className || ""}`}>
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-lg font-semibold tabular-nums">{value}</span>
      {sub && <span className="text-xs text-muted-foreground">{sub}</span>}
    </div>
  )
}

export function SimulationPage() {
  const [underlyings, setUnderlyings] = useState<Record<string, UnderlyingMeta>>({})
  const [availableDates, setAvailableDates] = useState<string[]>([])
  const [availableTimestamps, setAvailableTimestamps] = useState<string[]>([])
  const [optionChain, setOptionChain] = useState<OptionChainRow[]>([])
  const [spot, setSpot] = useState<number | null>(null)

  // Portfolio state
  const [openLegs, setOpenLegs] = useState<OpenLeg[]>([])
  const [closedPositions, setClosedPositions] = useState<ClosedPosition[]>([])
  const [history, setHistory] = useState<HistoryEntry[]>([])

  const [result, setResult] = useState<SimulationResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [chainLoading, setChainLoading] = useState(false)
  const [showClosedPositions, setShowClosedPositions] = useState(false)
  const [isChainCollapsed, setIsChainCollapsed] = useState(false)

  const [form, setForm] = useState({
    underlying_scrip: "NIFTY",
    expiry_flag: "WEEK",
    expiry_code: "1",
    entry_date: "",
    current_timestamp: "",
    exit_date: "",
    interval: "1",
  })

  // Load underlyings on mount
  useEffect(() => {
    request<{ underlyings: Record<string, UnderlyingMeta> }>("/underlyings").then(
      (r) => setUnderlyings(r.underlyings)
    )
  }, [])

  // Get lot size for current underlying
  const lotSize = useMemo(() => {
    const meta = underlyings[form.underlying_scrip]
    return meta?.lot_size || 50
  }, [underlyings, form.underlying_scrip])

  // Load available dates when underlying/expiry changes
  useEffect(() => {
    if (!form.underlying_scrip) return
    simulationApi
      .availableDates(
        form.underlying_scrip,
        form.expiry_flag,
        parseInt(form.expiry_code)
      )
      .then((r) => {
        setAvailableDates(r.dates)
        if (r.dates.length > 0 && !form.entry_date) {
          const latestDate = r.dates[r.dates.length - 1]
          setForm((f) => ({
            ...f,
            entry_date: latestDate,
            exit_date: latestDate,
          }))
        }
      })
      .catch(() => setAvailableDates([]))
  }, [form.underlying_scrip, form.expiry_flag, form.expiry_code])

  // Load available timestamps when entry date changes
  useEffect(() => {
    if (!form.entry_date || !form.interval) return
    simulationApi
      .availableTimestamps(
        form.underlying_scrip,
        form.expiry_flag,
        parseInt(form.expiry_code),
        form.entry_date,
        form.interval
      )
      .then((r) => {
        setAvailableTimestamps(r.timestamps)
        if (r.timestamps.length > 0 && !form.current_timestamp) {
          setForm((f) => ({
            ...f,
            current_timestamp: r.timestamps[0],
          }))
        }
      })
      .catch(() => setAvailableTimestamps([]))
  }, [
    form.entry_date,
    form.underlying_scrip,
    form.expiry_flag,
    form.expiry_code,
    form.interval,
  ])

  // Load option chain when timestamp changes
  useEffect(() => {
    if (!form.entry_date || !form.current_timestamp) return
    setChainLoading(true)
    simulationApi
      .optionChain(
        form.underlying_scrip,
        form.expiry_flag,
        parseInt(form.expiry_code),
        form.entry_date,
        form.interval,
        form.current_timestamp
      )
      .then((r) => {
        setOptionChain(r.rows)
        setSpot(r.spot)
      })
      .catch(() => {
        setOptionChain([])
        setSpot(null)
      })
      .finally(() => setChainLoading(false))
  }, [
    form.current_timestamp,
    form.entry_date,
    form.underlying_scrip,
    form.expiry_flag,
    form.expiry_code,
    form.interval,
  ])

  // Get current prices for open legs
  const getCurrentPrice = useCallback(
    (strike: number, optionType: "CE" | "PE"): number | null => {
      const row = optionChain.find((r) => r.strike_price === strike)
      if (!row) return null
      return optionType === "CE" ? row.ce_close : row.pe_close
    },
    [optionChain]
  )

  // Calculate unrealized P&L for open positions
  const unrealizedPnl = useMemo(() => {
    let total = 0
    for (const leg of openLegs) {
      const currentPrice = getCurrentPrice(leg.strike_price, leg.option_type)
      if (currentPrice === null) continue
      const quantity = leg.lots * lotSize
      if (leg.action === "BUY") {
        total += (currentPrice - leg.entry_price) * quantity
      } else {
        total += (leg.entry_price - currentPrice) * quantity
      }
    }
    return total
  }, [openLegs, getCurrentPrice, lotSize])

  // Calculate realized P&L from closed positions
  const realizedPnl = useMemo(() => {
    return closedPositions.reduce((sum, pos) => sum + pos.realized_pnl, 0)
  }, [closedPositions])

  // Total P&L
  const totalPnl = realizedPnl + unrealizedPnl

  // Time navigation functions
  const navigateTime = (minutes: number) => {
    if (availableTimestamps.length === 0 || !form.current_timestamp) return

    const currentIdx = availableTimestamps.indexOf(form.current_timestamp)
    if (currentIdx === -1) return

    const intervalMinutes = parseInt(form.interval) || 1
    const steps = Math.round(minutes / intervalMinutes)
    const targetIdx = Math.max(
      0,
      Math.min(availableTimestamps.length - 1, currentIdx + steps)
    )

    if (targetIdx !== currentIdx) {
      setForm((f) => ({
        ...f,
        current_timestamp: availableTimestamps[targetIdx],
      }))
    }
  }

  // Add a new leg
  const handleAddLeg = (
    strike: number,
    optionType: "CE" | "PE",
    action: "BUY" | "SELL",
    price: number | null
  ) => {
    if (price === null) {
      toast.error("No price available for this strike")
      return
    }
    if (!form.current_timestamp) {
      toast.error("Please select a timestamp first")
      return
    }

    // Save history for undo
    setHistory((h) => [
      ...h,
      {
        type: "add",
        previousOpenLegs: [...openLegs],
        previousClosedPositions: [...closedPositions],
      },
    ])

    const newLeg: OpenLeg = {
      id: generateId(),
      strike_price: strike,
      option_type: optionType,
      action,
      lots: 1,
      entry_price: price,
      entry_timestamp: form.current_timestamp,
    }

    setOpenLegs([...openLegs, newLeg])
    toast.success(`Added ${action} ${strike} ${optionType} @ ₹${fmt(price)}`)
  }

  // Exit/Square off a leg
  const handleExitLeg = (legId: string) => {
    const leg = openLegs.find((l) => l.id === legId)
    if (!leg) return

    const currentPrice = getCurrentPrice(leg.strike_price, leg.option_type)
    if (currentPrice === null) {
      toast.error("No current price available for this strike")
      return
    }

    const quantity = leg.lots * lotSize
    let pnl: number
    if (leg.action === "BUY") {
      pnl = (currentPrice - leg.entry_price) * quantity
    } else {
      pnl = (leg.entry_price - currentPrice) * quantity
    }

    // Save history for undo
    setHistory((h) => [
      ...h,
      {
        type: "close",
        leg,
        previousOpenLegs: [...openLegs],
        previousClosedPositions: [...closedPositions],
      },
    ])

    const closedPos: ClosedPosition = {
      ...leg,
      exit_price: currentPrice,
      exit_timestamp: form.current_timestamp,
      realized_pnl: pnl,
    }

    setClosedPositions([...closedPositions, closedPos])
    setOpenLegs(openLegs.filter((l) => l.id !== legId))

    toast.success(
      `Closed ${leg.action} ${leg.strike_price} ${leg.option_type} @ ₹${fmt(currentPrice)} | P&L: ₹${fmt(pnl)}`
    )
  }

  // Update lots for a leg
  const handleUpdateLots = (legId: string, lots: number) => {
    setOpenLegs(
      openLegs.map((l) => (l.id === legId ? { ...l, lots: Math.max(1, lots) } : l))
    )
  }

  // Undo last action
  const handleUndo = () => {
    if (history.length === 0) return

    const lastEntry = history[history.length - 1]
    setOpenLegs(lastEntry.previousOpenLegs)
    setClosedPositions(lastEntry.previousClosedPositions)
    setHistory(history.slice(0, -1))
    toast.info("Action undone")
  }

  // Clear all positions
  const handleClearAll = () => {
    if (openLegs.length === 0 && closedPositions.length === 0) return

    setHistory((h) => [
      ...h,
      {
        type: "open",
        previousOpenLegs: [...openLegs],
        previousClosedPositions: [...closedPositions],
      },
    ])

    setOpenLegs([])
    setClosedPositions([])
    setResult(null)
    toast.info("All positions cleared")
  }

  // Run simulation (for full date range)
  const handleSimulate = async () => {
    if (openLegs.length === 0 && closedPositions.length === 0) {
      toast.error("Add at least one position to simulate")
      return
    }
    if (!form.exit_date) {
      toast.error("Please select an exit date")
      return
    }

    setLoading(true)
    setResult(null)
    try {
      // Combine open and closed legs for simulation
      const allLegs = [
        ...openLegs.map((l) => ({
          strike_price: l.strike_price,
          option_type: l.option_type,
          action: l.action,
          lots: l.lots,
        })),
      ]

      if (allLegs.length === 0) {
        toast.error("No open positions to simulate")
        setLoading(false)
        return
      }

      const res = await simulationApi.simulate({
        underlying_scrip: form.underlying_scrip,
        expiry_flag: form.expiry_flag,
        expiry_code: parseInt(form.expiry_code),
        entry_date: form.entry_date,
        exit_date: form.exit_date,
        interval: form.interval,
        legs: allLegs,
      })
      setResult(res)
    } catch (err: any) {
      toast.error(err?.detail || "Simulation failed")
    } finally {
      setLoading(false)
    }
  }

  // Net premium for open legs
  const netPremium = openLegs.reduce((acc, leg) => {
    const value = leg.entry_price * leg.lots * lotSize
    return leg.action === "BUY" ? acc - value : acc + value
  }, 0)

  // Find ATM strike
  const atmStrike = spot
    ? optionChain.reduce((closest, row) => {
        if (!closest) return row
        return Math.abs(row.strike_price - spot) <
          Math.abs(closest.strike_price - spot)
          ? row
          : closest
      }, optionChain[0])?.strike_price
    : null

  // Current timestamp index for navigation
  const currentTimestampIdx = availableTimestamps.indexOf(form.current_timestamp)
  const totalTimestamps = availableTimestamps.length

  return (
    <div className="flex flex-col gap-6 p-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">
          Strategy Simulation
        </h1>
        <p className="text-sm text-muted-foreground">
          Build and adjust option strategies with real-time P&L tracking
        </p>
      </div>

      {/* Configuration */}
      <Card>
        <CardContent className="pt-6">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                Underlying
              </span>
              <Select
                value={form.underlying_scrip}
                onValueChange={(v) =>
                  setForm({
                    ...form,
                    underlying_scrip: v,
                    entry_date: "",
                    exit_date: "",
                    current_timestamp: "",
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.keys(underlyings).map((u) => (
                    <SelectItem key={u} value={u}>
                      {u}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                Expiry Type
              </span>
              <Select
                value={form.expiry_flag}
                onValueChange={(v) =>
                  setForm({
                    ...form,
                    expiry_flag: v,
                    entry_date: "",
                    exit_date: "",
                    current_timestamp: "",
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="WEEK">Weekly</SelectItem>
                  <SelectItem value="MONTH">Monthly</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                Expiry Code
              </span>
              <Select
                value={form.expiry_code}
                onValueChange={(v) =>
                  setForm({
                    ...form,
                    expiry_code: v,
                    entry_date: "",
                    exit_date: "",
                    current_timestamp: "",
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">Current</SelectItem>
                  <SelectItem value="2">Next</SelectItem>
                  <SelectItem value="3">Far</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                Interval
              </span>
              <Select
                value={form.interval}
                onValueChange={(v) =>
                  setForm({
                    ...form,
                    interval: v,
                    current_timestamp: "",
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INTERVALS.map((i) => (
                    <SelectItem key={i.value} value={i.value}>
                      {i.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                Date
              </span>
              <Select
                value={form.entry_date}
                onValueChange={(v) =>
                  setForm({
                    ...form,
                    entry_date: v,
                    current_timestamp: "",
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select" />
                </SelectTrigger>
                <SelectContent>
                  {availableDates.map((d) => (
                    <SelectItem key={d} value={d}>
                      {d}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                Time
              </span>
              <Select
                value={form.current_timestamp}
                onValueChange={(v) => setForm({ ...form, current_timestamp: v })}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Select">
                    {form.current_timestamp
                      ? formatTime(form.current_timestamp)
                      : "Select"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent className="max-h-60">
                  {availableTimestamps.map((ts) => (
                    <SelectItem key={ts} value={ts}>
                      {formatTime(ts)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Time Navigation */}
          {form.current_timestamp && availableTimestamps.length > 0 && (
            <>
              <Separator className="my-4" />
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted-foreground">Navigate:</span>
                  <div className="flex gap-1">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigateTime(-30)}
                      disabled={currentTimestampIdx <= 0}
                    >
                      -30m
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigateTime(-15)}
                      disabled={currentTimestampIdx <= 0}
                    >
                      -15m
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigateTime(-5)}
                      disabled={currentTimestampIdx <= 0}
                    >
                      -5m
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigateTime(5)}
                      disabled={currentTimestampIdx >= totalTimestamps - 1}
                    >
                      +5m
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigateTime(15)}
                      disabled={currentTimestampIdx >= totalTimestamps - 1}
                    >
                      +15m
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigateTime(30)}
                      disabled={currentTimestampIdx >= totalTimestamps - 1}
                    >
                      +30m
                    </Button>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <div className="text-sm">
                    <span className="text-muted-foreground">Current: </span>
                    <span className="font-medium">
                      {form.current_timestamp
                        ? formatDateTime(form.current_timestamp)
                        : "-"}
                    </span>
                  </div>
                  {/* P&L Summary Badge */}
                  <div className="flex gap-2">
                    {realizedPnl !== 0 && (
                      <Badge variant="outline" className="text-xs">
                        Realized: ₹{fmt(realizedPnl, 0)}
                      </Badge>
                    )}
                    {openLegs.length > 0 && (
                      <Badge
                        variant={unrealizedPnl >= 0 ? "default" : "destructive"}
                        className="text-xs"
                      >
                        Unrealized: ₹{fmt(unrealizedPnl, 0)}
                      </Badge>
                    )}
                    {(realizedPnl !== 0 || openLegs.length > 0) && (
                      <Badge
                        variant={totalPnl >= 0 ? "default" : "destructive"}
                        className="text-sm font-semibold"
                      >
                        Total: ₹{fmt(totalPnl, 0)}
                      </Badge>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Main content: Option Chain + Strategy Builder */}
      <div className="flex gap-4">
        {/* Collapse/Expand Button */}
        <Button
          variant="outline"
          size="sm"
          className="h-auto min-h-[200px] w-8 rounded-lg px-0 py-4"
          onClick={() => setIsChainCollapsed(!isChainCollapsed)}
          title={isChainCollapsed ? "Show Option Chain" : "Hide Option Chain"}
        >
          <span className="text-lg">{isChainCollapsed ? "›" : "‹"}</span>
        </Button>

        {/* Option Chain - Collapsible */}
        <div
          className={`transition-all duration-300 ease-in-out overflow-hidden ${
            isChainCollapsed ? "w-0 opacity-0" : "flex-1 opacity-100"
          }`}
        >
          {!isChainCollapsed && (
            <Card className="h-full">
              <CardHeader className="border-b py-3">
                <div className="flex items-center justify-between">
                  <CardTitle className="text-base">
                    Option Chain
                    {form.current_timestamp && (
                      <span className="ml-2 text-sm font-normal text-muted-foreground">
                        @ {formatDateTime(form.current_timestamp)}
                      </span>
                    )}
                  </CardTitle>
                  {spot && <Badge variant="outline">Spot: {fmt(spot, 2)}</Badge>}
                </div>
              </CardHeader>
              <CardContent className="p-0">
                {chainLoading ? (
                  <div className="p-4">
                    <Skeleton className="h-[400px] w-full" />
                  </div>
                ) : optionChain.length === 0 ? (
                  <div className="flex h-[400px] items-center justify-center text-muted-foreground">
                    {form.current_timestamp
                      ? "No data available for this timestamp"
                      : "Select date and time to view option chain"}
                  </div>
                ) : (
                  <div className="max-h-[500px] overflow-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="sticky top-0 bg-card text-right">
                            CE OI
                          </TableHead>
                          <TableHead className="sticky top-0 bg-card text-right">
                            CE IV
                          </TableHead>
                          <TableHead className="sticky top-0 bg-card text-right">
                            CE LTP
                          </TableHead>
                          <TableHead className="sticky top-0 bg-card text-center">
                            CE
                          </TableHead>
                          <TableHead className="sticky top-0 bg-card text-center font-bold">
                            Strike
                          </TableHead>
                          <TableHead className="sticky top-0 bg-card text-center">
                            PE
                          </TableHead>
                          <TableHead className="sticky top-0 bg-card text-right">
                            PE LTP
                          </TableHead>
                          <TableHead className="sticky top-0 bg-card text-right">
                            PE IV
                          </TableHead>
                          <TableHead className="sticky top-0 bg-card text-right">
                            PE OI
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {optionChain.map((row) => {
                          const isAtm = row.strike_price === atmStrike
                          return (
                            <TableRow
                              key={row.strike_price}
                              className={isAtm ? "bg-accent/50" : ""}
                            >
                              <TableCell className="text-right text-xs">
                                {row.ce_oi
                                  ? (row.ce_oi / 1000).toFixed(1) + "K"
                                  : "-"}
                              </TableCell>
                              <TableCell className="text-right">
                                {fmt(row.ce_iv, 1)}
                              </TableCell>
                              <TableCell className="text-right font-medium">
                                {fmt(row.ce_close, 2)}
                              </TableCell>
                              <TableCell className="text-center">
                                <div className="flex justify-center gap-1">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-6 w-6 p-0 text-green-500 hover:bg-green-500/20 hover:text-green-400"
                                    onClick={() =>
                                      handleAddLeg(
                                        row.strike_price,
                                        "CE",
                                        "BUY",
                                        row.ce_close
                                      )
                                    }
                                    title="Buy CE"
                                  >
                                    +
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-6 w-6 p-0 text-red-500 hover:bg-red-500/20 hover:text-red-400"
                                    onClick={() =>
                                      handleAddLeg(
                                        row.strike_price,
                                        "CE",
                                        "SELL",
                                        row.ce_close
                                      )
                                    }
                                    title="Sell CE"
                                  >
                                    -
                                  </Button>
                                </div>
                              </TableCell>
                              <TableCell className="text-center font-bold">
                                {row.strike_price}
                                {isAtm && (
                                  <span className="ml-1 text-xs text-muted-foreground">
                                    ATM
                                  </span>
                                )}
                              </TableCell>
                              <TableCell className="text-center">
                                <div className="flex justify-center gap-1">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-6 w-6 p-0 text-green-500 hover:bg-green-500/20 hover:text-green-400"
                                    onClick={() =>
                                      handleAddLeg(
                                        row.strike_price,
                                        "PE",
                                        "BUY",
                                        row.pe_close
                                      )
                                    }
                                    title="Buy PE"
                                  >
                                    +
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-6 w-6 p-0 text-red-500 hover:bg-red-500/20 hover:text-red-400"
                                    onClick={() =>
                                      handleAddLeg(
                                        row.strike_price,
                                        "PE",
                                        "SELL",
                                        row.pe_close
                                      )
                                    }
                                    title="Sell PE"
                                  >
                                    -
                                  </Button>
                                </div>
                              </TableCell>
                              <TableCell className="text-right font-medium">
                                {fmt(row.pe_close, 2)}
                              </TableCell>
                              <TableCell className="text-right">
                                {fmt(row.pe_iv, 1)}
                              </TableCell>
                              <TableCell className="text-right text-xs">
                                {row.pe_oi
                                  ? (row.pe_oi / 1000).toFixed(1) + "K"
                                  : "-"}
                              </TableCell>
                            </TableRow>
                          )
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </div>

        {/* Strategy Builder / Portfolio - Expands when chain is collapsed */}
        <Card className={`transition-all duration-300 ${isChainCollapsed ? "flex-1" : "w-[400px] min-w-[400px]"}`}>
          <CardHeader className="border-b py-3">
            <div className="flex items-center justify-between">
              <CardTitle className="text-base">Portfolio</CardTitle>
              <div className="flex gap-1">
                {history.length > 0 && (
                  <Button size="sm" variant="ghost" onClick={handleUndo} title="Undo">
                    ↶
                  </Button>
                )}
                {(openLegs.length > 0 || closedPositions.length > 0) && (
                  <Button size="sm" variant="ghost" onClick={handleClearAll}>
                    Clear
                  </Button>
                )}
              </div>
            </div>
          </CardHeader>
          <CardContent className={`${isChainCollapsed ? "p-6" : "p-4"} overflow-auto`} style={{ maxHeight: isChainCollapsed ? "none" : "600px" }}>
            {openLegs.length === 0 && closedPositions.length === 0 ? (
              <div className={`flex items-center justify-center text-muted-foreground ${isChainCollapsed ? "h-48 text-base" : "h-32 text-sm"}`}>
                {isChainCollapsed
                  ? "Click the arrow to expand Option Chain and add positions"
                  : "Click +/- on option chain to add positions"
                }
              </div>
            ) : (
              <div className={`flex flex-col ${isChainCollapsed ? "gap-6" : "gap-3"}`}>
                {/* Open Positions */}
                {openLegs.length > 0 && (
                  <div>
                    <div className={`mb-3 font-medium text-muted-foreground ${isChainCollapsed ? "text-sm" : "text-xs"}`}>
                      Open Positions ({openLegs.length})
                    </div>
                    <div className={isChainCollapsed ? "grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3" : ""}>
                      {openLegs.map((leg) => {
                        const currentPrice = getCurrentPrice(
                          leg.strike_price,
                          leg.option_type
                        )
                        const quantity = leg.lots * lotSize
                        let legPnl = 0
                        if (currentPrice !== null) {
                          if (leg.action === "BUY") {
                            legPnl = (currentPrice - leg.entry_price) * quantity
                          } else {
                            legPnl = (leg.entry_price - currentPrice) * quantity
                          }
                        }

                        return (
                          <div
                            key={leg.id}
                            className={`flex items-center justify-between rounded-md border ${isChainCollapsed ? "p-3 mb-0" : "p-2 mb-2"}`}
                          >
                            <div className="flex flex-col gap-1">
                              <div className="flex items-center gap-2">
                                <Badge
                                  variant={
                                    leg.action === "BUY" ? "default" : "destructive"
                                  }
                                  className={isChainCollapsed ? "text-sm" : ""}
                                >
                                  {leg.action}
                                </Badge>
                                <span className={`font-medium ${isChainCollapsed ? "text-lg" : ""}`}>
                                  {leg.strike_price}
                                </span>
                                <Badge variant="outline" className={isChainCollapsed ? "text-sm" : ""}>
                                  {leg.option_type}
                                </Badge>
                              </div>
                              <div className={`flex items-center gap-2 text-muted-foreground ${isChainCollapsed ? "text-sm" : "text-xs"}`}>
                                <span>Entry: ₹{fmt(leg.entry_price)}</span>
                                <span>→</span>
                                <span>
                                  LTP: ₹{currentPrice !== null ? fmt(currentPrice) : "-"}
                                </span>
                                <span
                                  className={`font-medium ${legPnl >= 0 ? "text-green-500" : "text-red-500"}`}
                                >
                                  (₹{fmt(legPnl, 0)})
                                </span>
                              </div>
                            </div>
                            <div className="flex items-center gap-2">
                              <Input
                                type="number"
                              min="1"
                              value={leg.lots}
                              onChange={(e) =>
                                handleUpdateLots(
                                  leg.id,
                                  parseInt(e.target.value) || 1
                                )
                              }
                              className="h-7 w-12 text-center"
                            />
                            <Button
                              size="sm"
                              variant="destructive"
                              className="h-7 w-7 p-0"
                              onClick={() => handleExitLeg(leg.id)}
                              title="Exit/Square off"
                            >
                              ✕
                            </Button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
                )}

                {/* Closed Positions Toggle */}
                {closedPositions.length > 0 && (
                  <div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="mb-2 w-full justify-between text-xs"
                      onClick={() => setShowClosedPositions(!showClosedPositions)}
                    >
                      <span>
                        Closed Positions ({closedPositions.length}) | Realized: ₹
                        {fmt(realizedPnl, 0)}
                      </span>
                      <span>{showClosedPositions ? "▲" : "▼"}</span>
                    </Button>

                    {showClosedPositions && (
                      <div className="max-h-40 overflow-auto rounded border bg-muted/30 p-2">
                        {closedPositions.map((pos) => (
                          <div
                            key={pos.id}
                            className="mb-1 flex items-center justify-between text-xs"
                          >
                            <span>
                              {pos.action} {pos.strike_price} {pos.option_type}
                            </span>
                            <span>
                              ₹{fmt(pos.entry_price)} → ₹{fmt(pos.exit_price)}
                            </span>
                            <span
                              className={
                                pos.realized_pnl >= 0
                                  ? "text-green-500"
                                  : "text-red-500"
                              }
                            >
                              ₹{fmt(pos.realized_pnl, 0)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <Separator className="my-2" />

                {/* P&L Summary */}
                <div className="space-y-1 text-sm">
                  {openLegs.length > 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Net Premium:</span>
                      <span
                        className={`font-medium ${
                          netPremium >= 0 ? "text-green-500" : "text-red-500"
                        }`}
                      >
                        {netPremium >= 0 ? "Credit " : "Debit "}₹
                        {fmt(Math.abs(netPremium), 0)}
                      </span>
                    </div>
                  )}
                  {realizedPnl !== 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Realized P&L:</span>
                      <span
                        className={`font-medium ${
                          realizedPnl >= 0 ? "text-green-500" : "text-red-500"
                        }`}
                      >
                        ₹{fmt(realizedPnl, 0)}
                      </span>
                    </div>
                  )}
                  {openLegs.length > 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Unrealized P&L:</span>
                      <span
                        className={`font-medium ${
                          unrealizedPnl >= 0 ? "text-green-500" : "text-red-500"
                        }`}
                      >
                        ₹{fmt(unrealizedPnl, 0)}
                      </span>
                    </div>
                  )}
                  {(realizedPnl !== 0 || openLegs.length > 0) && (
                    <div className="flex justify-between border-t pt-1">
                      <span className="font-medium">Total P&L:</span>
                      <span
                        className={`font-bold ${
                          totalPnl >= 0 ? "text-green-500" : "text-red-500"
                        }`}
                      >
                        ₹{fmt(totalPnl, 0)}
                      </span>
                    </div>
                  )}
                </div>

                {/* Payoff Chart */}
                {openLegs.length > 0 && (
                  <div className="mt-3">
                    <div className="mb-2 text-sm font-medium text-muted-foreground">
                      Payoff at Expiry
                    </div>
                    <PayoffChart
                      legs={openLegs}
                      spot={spot}
                      lotSize={lotSize}
                      height={isChainCollapsed ? 280 : 180}
                    />
                  </div>
                )}

                {/* Simulation button */}
                {openLegs.length > 0 && (
                  <div className="mt-2">
                    <div className="mb-2 flex gap-2">
                      <div className="flex flex-1 flex-col gap-1">
                        <span className="text-xs text-muted-foreground">
                          Exit Date
                        </span>
                        <Select
                          value={form.exit_date}
                          onValueChange={(v) => setForm({ ...form, exit_date: v })}
                        >
                          <SelectTrigger className="h-8">
                            <SelectValue placeholder="Select" />
                          </SelectTrigger>
                          <SelectContent>
                            {availableDates
                              .filter((d) => d >= form.entry_date)
                              .map((d) => (
                                <SelectItem key={d} value={d}>
                                  {d}
                                </SelectItem>
                              ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    <Button
                      className="w-full"
                      onClick={handleSimulate}
                      disabled={loading || openLegs.length === 0}
                    >
                      {loading ? "Simulating..." : "Run Full Simulation"}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Loading skeleton */}
      {loading && (
        <div className="flex flex-col gap-4">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-[300px] w-full" />
        </div>
      )}

      {/* Results */}
      {result && (
        <>
          {/* Summary Metrics */}
          <Card>
            <CardHeader className="border-b">
              <CardTitle>Simulation Results</CardTitle>
            </CardHeader>
            <CardContent className="pt-4">
              <div className="grid grid-cols-3 gap-6 sm:grid-cols-4 lg:grid-cols-6">
                <Metric
                  label="Net P&L"
                  value={`₹${fmt(result.summary.net_pnl)}`}
                  className={
                    result.summary.net_pnl >= 0 ? "text-green-500" : "text-red-500"
                  }
                />
                <Metric
                  label="Gross P&L"
                  value={`₹${fmt(result.summary.gross_pnl)}`}
                />
                <Metric
                  label="Total Charges"
                  value={`₹${fmt(result.summary.total_charges)}`}
                />
                <Metric
                  label="Max P&L"
                  value={`₹${fmt(result.summary.max_pnl)}`}
                />
                <Metric
                  label="Min P&L"
                  value={`₹${fmt(result.summary.min_pnl)}`}
                />
                <Metric
                  label="Total Lots"
                  value={`${result.summary.lots_total}`}
                  sub={`${result.summary.quantity_total} qty`}
                />
              </div>
              <Separator className="my-4" />
              <div className="grid grid-cols-3 gap-6 sm:grid-cols-4 lg:grid-cols-7">
                <Metric
                  label="Entry Value"
                  value={`₹${fmt(result.summary.entry_value)}`}
                />
                <Metric
                  label="Exit Value"
                  value={`₹${fmt(result.summary.exit_value)}`}
                />
                <Metric
                  label="Brokerage"
                  value={`₹${fmt(result.charges_breakdown.brokerage)}`}
                />
                <Metric
                  label="STT"
                  value={`₹${fmt(result.charges_breakdown.stt)}`}
                />
                <Metric
                  label="Exchange Txn"
                  value={`₹${fmt(result.charges_breakdown.exchange_txn)}`}
                />
                <Metric
                  label="GST"
                  value={`₹${fmt(result.charges_breakdown.gst)}`}
                />
                <Metric
                  label="Stamp Duty"
                  value={`₹${fmt(result.charges_breakdown.stamp_duty)}`}
                />
              </div>
            </CardContent>
          </Card>

          {/* P&L Chart */}
          <Card>
            <CardHeader className="border-b">
              <CardTitle>P&L Progression</CardTitle>
            </CardHeader>
            <CardContent className="p-2">
              <LineChart
                data={result.pnl_curve}
                color={result.summary.net_pnl >= 0 ? "#22c55e" : "#ef4444"}
                title="P&L"
                valueKey="net_pnl"
                height={350}
              />
            </CardContent>
          </Card>

          {/* Leg Breakdown */}
          <Card>
            <CardHeader className="border-b">
              <CardTitle>Leg-wise P&L Breakdown</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Strike</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Action</TableHead>
                    <TableHead className="text-right">Lots</TableHead>
                    <TableHead className="text-right">Qty</TableHead>
                    <TableHead className="text-right">Entry</TableHead>
                    <TableHead className="text-right">Exit</TableHead>
                    <TableHead className="text-right">P&L</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {result.leg_details.map((leg, idx) => (
                    <TableRow
                      key={idx}
                      className={leg.leg_pnl >= 0 ? "" : "text-red-400"}
                    >
                      <TableCell className="font-medium">
                        {leg.strike_price}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline">{leg.option_type}</Badge>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            leg.action === "BUY" ? "default" : "destructive"
                          }
                        >
                          {leg.action}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">{leg.lots}</TableCell>
                      <TableCell className="text-right">{leg.quantity}</TableCell>
                      <TableCell className="text-right">
                        {fmt(leg.entry_price)}
                      </TableCell>
                      <TableCell className="text-right">
                        {fmt(leg.exit_price)}
                      </TableCell>
                      <TableCell className="text-right font-semibold">
                        ₹{fmt(leg.leg_pnl)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
