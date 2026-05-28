from pydantic import BaseModel, field_validator


class ConfigCreate(BaseModel):
    client_id: str
    api_key: str
    api_secret: str

    @field_validator("client_id", "api_key", "api_secret")
    @classmethod
    def not_empty(cls, v: str) -> str:
        if not v or not v.strip():
            raise ValueError("Field cannot be empty")
        return v.strip()


class ConfigResponse(BaseModel):
    client_id: str
    api_key_masked: str
    api_secret_masked: str
    created_at: str
    updated_at: str

    model_config = {"from_attributes": True}


class ConfigExistsResponse(BaseModel):
    exists: bool
    client_id: str | None = None


class LoginRequest(BaseModel):
    pin: str
    totp: str

    @field_validator("pin", "totp")
    @classmethod
    def not_empty(cls, v: str) -> str:
        if not v or not v.strip():
            raise ValueError("Field cannot be empty")
        return v.strip()


class LoginResponse(BaseModel):
    dhan_client_id: str
    dhan_client_name: str
    access_token: str
    expiry_time: str


class SessionStatusResponse(BaseModel):
    active: bool
    dhan_client_id: str | None = None
    dhan_client_name: str | None = None
    expiry_time: str | None = None
    is_expired: bool = True


class MessageResponse(BaseModel):
    message: str


# --- Download schemas ---
class DownloadRequest(BaseModel):
    underlying_scrip: str
    exchange_segment: str
    instrument: str
    security_id: int
    option_type: str          # "CALL", "PUT", "BOTH"
    expiry_flags: list[str]   # ["MONTH"], ["WEEK"], or ["MONTH", "WEEK"]
    expiry_codes: list[int]   # [1], [1,2], [1,2,3]  (1=current, 2=next, 3=far)
    strike_range: int = 10    # ATM +/- N
    interval: str = "1"       # "1","5","15","25","60","D"
    from_date: str
    to_date: str

    @field_validator("underlying_scrip", "exchange_segment", "instrument", "option_type", "interval", "from_date", "to_date")
    @classmethod
    def not_empty_str(cls, v: str) -> str:
        if not v or not v.strip():
            raise ValueError("Field cannot be empty")
        return v.strip()

    @field_validator("expiry_flags")
    @classmethod
    def valid_expiry_flags(cls, v: list[str]) -> list[str]:
        if not v:
            raise ValueError("At least one expiry type is required")
        return v

    @field_validator("expiry_codes")
    @classmethod
    def valid_expiry_codes(cls, v: list[int]) -> list[int]:
        if not v:
            raise ValueError("At least one expiry code is required")
        return v


class DownloadProgress(BaseModel):
    job_id: str
    status: str
    total_requests: int
    completed_requests: int
    skipped_requests: int
    failed_requests: int
    rows_downloaded: int
    error_message: str | None = None
    started_at: str | None = None
    completed_at: str | None = None


class DownloadHistoryItem(BaseModel):
    underlying_scrip: str
    expiry_flag: str
    expiry_code: int
    interval: str
    strike_label: str
    option_type: str
    from_date: str
    to_date: str
    row_count: int
    downloaded_at: str


class DownloadHistoryResponse(BaseModel):
    items: list[DownloadHistoryItem]
    total: int


class RateLimitStatus(BaseModel):
    requests_today: int
    daily_limit: int
    daily_remaining: int


# --- Straddle schemas ---
class StraddleUnderlyingsResponse(BaseModel):
    underlyings: list[str]


class StraddleDatesResponse(BaseModel):
    dates: list[str]


class StraddleRow(BaseModel):
    timestamp: str
    strike_price: float | None
    ce_open: float | None
    ce_high: float | None
    ce_low: float | None
    ce_close: float | None
    pe_open: float | None
    pe_high: float | None
    pe_low: float | None
    pe_close: float | None
    combined_premium: float | None
    ce_iv: float | None
    pe_iv: float | None
    ce_volume: int | None
    pe_volume: int | None
    ce_oi: int | None
    pe_oi: int | None
    spot: float | None


class StraddleDataResponse(BaseModel):
    rows: list[StraddleRow]
    total: int


# --- Backtest schemas ---
class BacktestRequest(BaseModel):
    underlying_scrip: str
    expiry_flag: str
    expiry_code: int = 1
    from_date: str
    to_date: str
    interval: str = "1"
    capital: float = 1_000_000
    sizing_mode: str = "fixed_lots"  # fixed_lots, fixed_money, fixed_percentage
    lots: int = 1
    fixed_money: float | None = None
    fixed_percentage: float | None = None


# --- Simulation schemas ---
class OptionChainRow(BaseModel):
    strike_price: float
    ce_close: float | None = None
    ce_iv: float | None = None
    ce_oi: int | None = None
    pe_close: float | None = None
    pe_iv: float | None = None
    pe_oi: int | None = None


class OptionChainResponse(BaseModel):
    rows: list[OptionChainRow]
    spot: float | None = None
    date: str
    timestamp: str | None = None
    underlying_scrip: str


class AvailableDatesResponse(BaseModel):
    dates: list[str]


class AvailableTimestampsResponse(BaseModel):
    timestamps: list[str]


class StrategyLeg(BaseModel):
    strike_price: float
    option_type: str  # "CE" or "PE"
    action: str  # "BUY" or "SELL"
    lots: int = 1


class SimulationRequest(BaseModel):
    underlying_scrip: str
    expiry_flag: str
    expiry_code: int
    entry_date: str
    exit_date: str
    interval: str = "D"
    legs: list[StrategyLeg]


class SimulationPnlPoint(BaseModel):
    timestamp: str
    net_pnl: float
    spot: float | None = None


class SimulationLegDetail(BaseModel):
    strike_price: float
    option_type: str
    action: str
    lots: int
    quantity: int
    entry_price: float
    exit_price: float
    leg_pnl: float


class SimulationSummary(BaseModel):
    net_pnl: float
    gross_pnl: float
    total_charges: float
    max_pnl: float
    min_pnl: float
    entry_value: float
    exit_value: float
    lots_total: int
    quantity_total: int


class SimulationResult(BaseModel):
    summary: SimulationSummary
    pnl_curve: list[SimulationPnlPoint]
    leg_details: list[SimulationLegDetail]
    charges_breakdown: dict


class StrategyPnlRequest(BaseModel):
    underlying_scrip: str
    expiry_flag: str
    expiry_code: int
    interval: str
    legs: list[StrategyLeg]
    entry_timestamp: str
    current_timestamp: str


class StrategyPnlLegDetail(BaseModel):
    strike_price: float
    option_type: str
    action: str
    lots: int
    quantity: int
    entry_price: float
    current_price: float
    leg_pnl: float


class StrategyPnlResponse(BaseModel):
    total_pnl: float
    entry_value: float
    current_value: float
    entry_spot: float | None = None
    current_spot: float | None = None
    leg_details: list[StrategyPnlLegDetail]
    entry_timestamp: str
    current_timestamp: str
