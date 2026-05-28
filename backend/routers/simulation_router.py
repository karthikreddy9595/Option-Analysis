"""Simulation router for custom options strategy P&L tracking."""

import logging

from fastapi import APIRouter, HTTPException, Query

from dependencies import ActiveSessionDep, DbDep, DuckDbDep
from schemas import (
    AvailableDatesResponse,
    AvailableTimestampsResponse,
    OptionChainResponse,
    OptionChainRow,
    SimulationLegDetail,
    SimulationPnlPoint,
    SimulationRequest,
    SimulationResult,
    SimulationSummary,
    StrategyPnlLegDetail,
    StrategyPnlRequest,
    StrategyPnlResponse,
)
from services.simulation_service import (
    get_available_dates,
    get_available_timestamps,
    get_option_chain,
    get_strategy_pnl_at_time,
    simulate_strategy,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/simulation", tags=["simulation"])


@router.get("/available-dates", response_model=AvailableDatesResponse)
def available_dates(
    session: ActiveSessionDep,
    duck: DuckDbDep,
    underlying_scrip: str = Query(...),
    expiry_flag: str = Query("WEEK"),
    expiry_code: int = Query(1),
) -> AvailableDatesResponse:
    """Get all dates that have option data for the given parameters."""
    dates = get_available_dates(duck, underlying_scrip, expiry_flag, expiry_code)
    return AvailableDatesResponse(dates=dates)


@router.get("/available-timestamps", response_model=AvailableTimestampsResponse)
def available_timestamps(
    session: ActiveSessionDep,
    duck: DuckDbDep,
    underlying_scrip: str = Query(...),
    expiry_flag: str = Query("WEEK"),
    expiry_code: int = Query(1),
    date: str = Query(...),
    interval: str = Query("1"),
) -> AvailableTimestampsResponse:
    """Get all timestamps for a specific date."""
    timestamps = get_available_timestamps(
        duck, underlying_scrip, expiry_flag, expiry_code, date, interval
    )
    return AvailableTimestampsResponse(timestamps=timestamps)


@router.get("/option-chain", response_model=OptionChainResponse)
def option_chain(
    session: ActiveSessionDep,
    duck: DuckDbDep,
    underlying_scrip: str = Query(...),
    expiry_flag: str = Query("WEEK"),
    expiry_code: int = Query(1),
    date: str = Query(...),
    interval: str = Query("D"),
    timestamp: str | None = Query(None),
) -> OptionChainResponse:
    """Get option chain for a specific date/timestamp with all available strikes."""
    result = get_option_chain(
        duck, underlying_scrip, expiry_flag, expiry_code, date, interval, timestamp
    )
    return OptionChainResponse(
        rows=[OptionChainRow(**r) for r in result["rows"]],
        spot=result["spot"],
        date=result["date"],
        timestamp=result.get("timestamp"),
        underlying_scrip=result["underlying_scrip"],
    )


@router.post("/simulate", response_model=SimulationResult)
def simulate(
    session: ActiveSessionDep,
    duck: DuckDbDep,
    db: DbDep,
    request: SimulationRequest,
) -> SimulationResult:
    """Run strategy simulation and return P&L progression."""
    result = simulate_strategy(duck, db, request)

    if "error" in result:
        raise HTTPException(status_code=400, detail=result["error"])

    return SimulationResult(
        summary=SimulationSummary(**result["summary"]),
        pnl_curve=[SimulationPnlPoint(**p) for p in result["pnl_curve"]],
        leg_details=[SimulationLegDetail(**l) for l in result["leg_details"]],
        charges_breakdown=result["charges_breakdown"],
    )


@router.post("/strategy-pnl", response_model=StrategyPnlResponse)
def strategy_pnl(
    session: ActiveSessionDep,
    duck: DuckDbDep,
    db: DbDep,
    request: StrategyPnlRequest,
) -> StrategyPnlResponse:
    """Calculate strategy P&L at a specific timestamp."""
    legs = [
        {
            "strike_price": leg.strike_price,
            "option_type": leg.option_type,
            "action": leg.action,
            "lots": leg.lots,
        }
        for leg in request.legs
    ]

    result = get_strategy_pnl_at_time(
        duck,
        db,
        request.underlying_scrip,
        request.expiry_flag,
        request.expiry_code,
        request.interval,
        legs,
        request.entry_timestamp,
        request.current_timestamp,
    )

    if "error" in result:
        raise HTTPException(status_code=400, detail=result["error"])

    return StrategyPnlResponse(
        total_pnl=result["total_pnl"],
        entry_value=result["entry_value"],
        current_value=result["current_value"],
        entry_spot=result["entry_spot"],
        current_spot=result["current_spot"],
        leg_details=[StrategyPnlLegDetail(**l) for l in result["leg_details"]],
        entry_timestamp=result["entry_timestamp"],
        current_timestamp=result["current_timestamp"],
    )
