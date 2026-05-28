import { request } from "./client"

export interface OptionChainRow {
  strike_price: number
  ce_close: number | null
  ce_iv: number | null
  ce_oi: number | null
  pe_close: number | null
  pe_iv: number | null
  pe_oi: number | null
}

export interface OptionChainResponse {
  rows: OptionChainRow[]
  spot: number | null
  date: string
  timestamp: string | null
  underlying_scrip: string
}

export interface StrategyLeg {
  strike_price: number
  option_type: "CE" | "PE"
  action: "BUY" | "SELL"
  lots: number
  entry_price?: number
}

export interface SimulationRequest {
  underlying_scrip: string
  expiry_flag: string
  expiry_code: number
  entry_date: string
  exit_date: string
  interval: string
  legs: StrategyLeg[]
}

export interface SimulationPnlPoint {
  timestamp: string
  net_pnl: number
  spot: number | null
}

export interface SimulationLegDetail {
  strike_price: number
  option_type: string
  action: string
  lots: number
  quantity: number
  entry_price: number
  exit_price: number
  leg_pnl: number
}

export interface SimulationSummary {
  net_pnl: number
  gross_pnl: number
  total_charges: number
  max_pnl: number
  min_pnl: number
  entry_value: number
  exit_value: number
  lots_total: number
  quantity_total: number
}

export interface SimulationResult {
  summary: SimulationSummary
  pnl_curve: SimulationPnlPoint[]
  leg_details: SimulationLegDetail[]
  charges_breakdown: {
    brokerage: number
    stt: number
    exchange_txn: number
    gst: number
    sebi: number
    stamp_duty: number
    total_charges: number
  }
}

export interface StrategyPnlRequest {
  underlying_scrip: string
  expiry_flag: string
  expiry_code: number
  interval: string
  legs: StrategyLeg[]
  entry_timestamp: string
  current_timestamp: string
}

export interface StrategyPnlLegDetail {
  strike_price: number
  option_type: string
  action: string
  lots: number
  quantity: number
  entry_price: number
  current_price: number
  leg_pnl: number
}

export interface StrategyPnlResponse {
  total_pnl: number
  entry_value: number
  current_value: number
  entry_spot: number | null
  current_spot: number | null
  leg_details: StrategyPnlLegDetail[]
  entry_timestamp: string
  current_timestamp: string
}

export const simulationApi = {
  availableDates: (underlying_scrip: string, expiry_flag: string, expiry_code: number) =>
    request<{ dates: string[] }>(
      `/simulation/available-dates?underlying_scrip=${underlying_scrip}&expiry_flag=${expiry_flag}&expiry_code=${expiry_code}`
    ),

  availableTimestamps: (
    underlying_scrip: string,
    expiry_flag: string,
    expiry_code: number,
    date: string,
    interval: string = "1"
  ) =>
    request<{ timestamps: string[] }>(
      `/simulation/available-timestamps?underlying_scrip=${underlying_scrip}&expiry_flag=${expiry_flag}&expiry_code=${expiry_code}&date=${date}&interval=${interval}`
    ),

  optionChain: (
    underlying_scrip: string,
    expiry_flag: string,
    expiry_code: number,
    date: string,
    interval: string = "D",
    timestamp?: string
  ) => {
    let url = `/simulation/option-chain?underlying_scrip=${underlying_scrip}&expiry_flag=${expiry_flag}&expiry_code=${expiry_code}&date=${date}&interval=${interval}`
    if (timestamp) {
      url += `&timestamp=${encodeURIComponent(timestamp)}`
    }
    return request<OptionChainResponse>(url)
  },

  simulate: (data: SimulationRequest) =>
    request<SimulationResult>("/simulation/simulate", { method: "POST", body: data }),

  strategyPnl: (data: StrategyPnlRequest) =>
    request<StrategyPnlResponse>("/simulation/strategy-pnl", { method: "POST", body: data }),
}
