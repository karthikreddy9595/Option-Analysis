"""Options Strategy Simulation Service.

Allows users to build custom option strategies and track P&L over time.
"""

import logging
from collections import defaultdict
from datetime import datetime, timedelta

import duckdb
from sqlalchemy.orm import Session

from config import UNDERLYING_META
from models import LotSize
from services.backtest_service import _calculate_charges, _get_slab

logger = logging.getLogger(__name__)


def get_available_dates(
    duck: duckdb.DuckDBPyConnection,
    underlying_scrip: str,
    expiry_flag: str,
    expiry_code: int,
) -> list[str]:
    """Get all dates that have option data for the given parameters."""
    rows = duck.execute(
        """
        SELECT DISTINCT CAST(timestamp AS DATE) AS trade_date
        FROM expired_options_ohlcv
        WHERE underlying_scrip = ?
          AND expiry_flag = ?
          AND expiry_code = ?
        ORDER BY trade_date
        """,
        [underlying_scrip, expiry_flag, expiry_code],
    ).fetchall()
    return [str(row[0]) for row in rows]


def get_available_timestamps(
    duck: duckdb.DuckDBPyConnection,
    underlying_scrip: str,
    expiry_flag: str,
    expiry_code: int,
    date: str,
    interval: str = "1",
) -> list[str]:
    """Get all timestamps for a specific date."""
    rows = duck.execute(
        """
        SELECT DISTINCT timestamp
        FROM expired_options_ohlcv
        WHERE underlying_scrip = ?
          AND expiry_flag = ?
          AND expiry_code = ?
          AND CAST(timestamp AS DATE) = CAST(? AS DATE)
          AND interval = ?
        ORDER BY timestamp
        """,
        [underlying_scrip, expiry_flag, expiry_code, date, interval],
    ).fetchall()
    return [row[0].isoformat() for row in rows]


def get_option_chain(
    duck: duckdb.DuckDBPyConnection,
    underlying_scrip: str,
    expiry_flag: str,
    expiry_code: int,
    date: str,
    interval: str = "D",
    timestamp: str | None = None,
) -> dict:
    """Get option chain for a specific date/timestamp with all available strikes."""

    if timestamp:
        # Get option chain at exact timestamp
        rows = duck.execute(
            """
            SELECT
                strike_price,
                MAX(CASE WHEN option_type = 'CE' THEN close END) AS ce_close,
                MAX(CASE WHEN option_type = 'CE' THEN iv END) AS ce_iv,
                MAX(CASE WHEN option_type = 'CE' THEN oi END) AS ce_oi,
                MAX(CASE WHEN option_type = 'PE' THEN close END) AS pe_close,
                MAX(CASE WHEN option_type = 'PE' THEN iv END) AS pe_iv,
                MAX(CASE WHEN option_type = 'PE' THEN oi END) AS pe_oi,
                MAX(spot) AS spot
            FROM expired_options_ohlcv
            WHERE underlying_scrip = ?
              AND expiry_flag = ?
              AND expiry_code = ?
              AND timestamp = ?
              AND interval = ?
            GROUP BY strike_price
            ORDER BY strike_price
            """,
            [underlying_scrip, expiry_flag, expiry_code, timestamp, interval],
        ).fetchall()
    else:
        # For daily interval or no timestamp, get the last bar of the day
        rows = duck.execute(
            """
            WITH ranked AS (
                SELECT
                    strike_price,
                    option_type,
                    close,
                    iv,
                    oi,
                    spot,
                    ROW_NUMBER() OVER (PARTITION BY strike_price, option_type ORDER BY timestamp DESC) as rn
                FROM expired_options_ohlcv
                WHERE underlying_scrip = ?
                  AND expiry_flag = ?
                  AND expiry_code = ?
                  AND CAST(timestamp AS DATE) = CAST(? AS DATE)
                  AND interval = ?
            )
            SELECT
                strike_price,
                MAX(CASE WHEN option_type = 'CE' THEN close END) AS ce_close,
                MAX(CASE WHEN option_type = 'CE' THEN iv END) AS ce_iv,
                MAX(CASE WHEN option_type = 'CE' THEN oi END) AS ce_oi,
                MAX(CASE WHEN option_type = 'PE' THEN close END) AS pe_close,
                MAX(CASE WHEN option_type = 'PE' THEN iv END) AS pe_iv,
                MAX(CASE WHEN option_type = 'PE' THEN oi END) AS pe_oi,
                MAX(spot) AS spot
            FROM ranked
            WHERE rn = 1
            GROUP BY strike_price
            ORDER BY strike_price
            """,
            [underlying_scrip, expiry_flag, expiry_code, date, interval],
        ).fetchall()

    if not rows:
        return {"rows": [], "spot": None, "date": date, "timestamp": timestamp, "underlying_scrip": underlying_scrip}

    chain_rows = []
    spot = None
    for row in rows:
        chain_rows.append({
            "strike_price": row[0],
            "ce_close": row[1],
            "ce_iv": row[2],
            "ce_oi": row[3],
            "pe_close": row[4],
            "pe_iv": row[5],
            "pe_oi": row[6],
        })
        if row[7] is not None:
            spot = row[7]

    return {
        "rows": chain_rows,
        "spot": spot,
        "date": date,
        "timestamp": timestamp,
        "underlying_scrip": underlying_scrip,
    }


def get_strategy_pnl_at_time(
    duck: duckdb.DuckDBPyConnection,
    db: Session,
    underlying_scrip: str,
    expiry_flag: str,
    expiry_code: int,
    interval: str,
    legs: list,
    entry_timestamp: str,
    current_timestamp: str,
) -> dict:
    """Calculate strategy P&L at a specific timestamp."""
    meta = UNDERLYING_META.get(underlying_scrip)
    if not meta:
        return {"error": f"Unknown underlying: {underlying_scrip}"}

    # Get lot size from database
    lot_row = db.query(LotSize).filter(LotSize.symbol == underlying_scrip).first()
    lot_size = lot_row.lot_size if lot_row else meta.get("lot_size", 50)

    if not legs:
        return {"error": "No strategy legs provided"}

    # Collect all strikes needed
    strikes_needed = list(set(leg["strike_price"] for leg in legs))

    # Get entry prices
    entry_rows = duck.execute(
        """
        SELECT strike_price, option_type, close, spot
        FROM expired_options_ohlcv
        WHERE underlying_scrip = ?
          AND expiry_flag = ?
          AND expiry_code = ?
          AND interval = ?
          AND timestamp = ?
          AND strike_price IN ({})
          AND option_type IN ('CE', 'PE')
        """.format(",".join("?" * len(strikes_needed))),
        [underlying_scrip, expiry_flag, expiry_code, interval, entry_timestamp] + strikes_needed,
    ).fetchall()

    entry_prices = {(row[0], row[1]): row[2] for row in entry_rows}
    entry_spot = entry_rows[0][3] if entry_rows else None

    # Get current prices
    current_rows = duck.execute(
        """
        SELECT strike_price, option_type, close, spot
        FROM expired_options_ohlcv
        WHERE underlying_scrip = ?
          AND expiry_flag = ?
          AND expiry_code = ?
          AND interval = ?
          AND timestamp = ?
          AND strike_price IN ({})
          AND option_type IN ('CE', 'PE')
        """.format(",".join("?" * len(strikes_needed))),
        [underlying_scrip, expiry_flag, expiry_code, interval, current_timestamp] + strikes_needed,
    ).fetchall()

    current_prices = {(row[0], row[1]): row[2] for row in current_rows}
    current_spot = current_rows[0][3] if current_rows else None

    # Calculate P&L for each leg
    leg_details = []
    total_pnl = 0.0
    entry_value = 0.0
    current_value = 0.0

    for leg in legs:
        key = (leg["strike_price"], leg["option_type"])
        entry_price = entry_prices.get(key)
        curr_price = current_prices.get(key)

        if entry_price is None or curr_price is None:
            continue

        quantity = leg["lots"] * lot_size

        if leg["action"] == "BUY":
            leg_pnl = (curr_price - entry_price) * quantity
            entry_value -= entry_price * quantity
            current_value += curr_price * quantity
        else:
            leg_pnl = (entry_price - curr_price) * quantity
            entry_value += entry_price * quantity
            current_value -= curr_price * quantity

        total_pnl += leg_pnl
        leg_details.append({
            "strike_price": leg["strike_price"],
            "option_type": leg["option_type"],
            "action": leg["action"],
            "lots": leg["lots"],
            "quantity": quantity,
            "entry_price": round(entry_price, 2),
            "current_price": round(curr_price, 2),
            "leg_pnl": round(leg_pnl, 2),
        })

    return {
        "total_pnl": round(total_pnl, 2),
        "entry_value": round(entry_value, 2),
        "current_value": round(current_value, 2),
        "entry_spot": entry_spot,
        "current_spot": current_spot,
        "leg_details": leg_details,
        "entry_timestamp": entry_timestamp,
        "current_timestamp": current_timestamp,
    }


def simulate_strategy(
    duck: duckdb.DuckDBPyConnection,
    db: Session,
    params,
) -> dict:
    """
    Simulate a custom options strategy over a date range.

    Returns P&L curve, leg breakdown, and summary metrics.
    """
    underlying = params.underlying_scrip
    meta = UNDERLYING_META.get(underlying)
    if not meta:
        return {"error": f"Unknown underlying: {underlying}"}

    # Get lot size from database
    lot_row = db.query(LotSize).filter(LotSize.symbol == underlying).first()
    lot_size = lot_row.lot_size if lot_row else meta.get("lot_size", 50)

    legs = params.legs
    if not legs:
        return {"error": "No strategy legs provided"}

    # Collect all strikes needed
    strikes_needed = list(set(leg.strike_price for leg in legs))

    # Load all data for the date range and required strikes
    rows = duck.execute(
        """
        SELECT timestamp, strike_price, option_type, close, spot
        FROM expired_options_ohlcv
        WHERE underlying_scrip = ?
          AND expiry_flag = ?
          AND expiry_code = ?
          AND interval = ?
          AND CAST(timestamp AS DATE) >= CAST(? AS DATE)
          AND CAST(timestamp AS DATE) <= CAST(? AS DATE)
          AND strike_price IN ({})
          AND option_type IN ('CE', 'PE')
        ORDER BY timestamp
        """.format(",".join("?" * len(strikes_needed))),
        [
            underlying,
            params.expiry_flag,
            params.expiry_code,
            params.interval,
            params.entry_date,
            params.exit_date,
        ] + strikes_needed,
    ).fetchall()

    if not rows:
        return {"error": "No data found for the given parameters"}

    # Build lookup: {timestamp: {(strike, option_type): close}}
    price_by_ts: dict[datetime, dict[tuple[float, str], float]] = defaultdict(dict)
    spot_by_ts: dict[datetime, float] = {}

    for ts, strike, opt_type, close_px, spot in rows:
        price_by_ts[ts][(strike, opt_type)] = close_px
        if spot is not None:
            spot_by_ts[ts] = spot

    timestamps = sorted(price_by_ts.keys())
    if not timestamps:
        return {"error": "No valid timestamps found"}

    # Get entry prices (first timestamp)
    entry_ts = timestamps[0]
    entry_prices = price_by_ts[entry_ts]

    # Validate all legs have entry prices
    leg_entries = []
    for leg in legs:
        key = (leg.strike_price, leg.option_type)
        if key not in entry_prices:
            return {"error": f"No entry price found for {leg.strike_price} {leg.option_type}"}
        leg_entries.append({
            "strike_price": leg.strike_price,
            "option_type": leg.option_type,
            "action": leg.action,
            "lots": leg.lots,
            "quantity": leg.lots * lot_size,
            "entry_price": entry_prices[key],
        })

    # Calculate entry value (negative for bought premium, positive for sold)
    entry_value = 0.0
    for le in leg_entries:
        premium = le["entry_price"] * le["quantity"]
        if le["action"] == "BUY":
            entry_value -= premium
        else:
            entry_value += premium

    # Track P&L over time
    pnl_curve = []
    max_pnl = float("-inf")
    min_pnl = float("inf")

    for ts in timestamps:
        prices = price_by_ts[ts]
        spot = spot_by_ts.get(ts)

        # Calculate current strategy value
        current_value = 0.0
        for le in leg_entries:
            key = (le["strike_price"], le["option_type"])
            current_price = prices.get(key, le["entry_price"])  # fallback to entry if missing
            premium = current_price * le["quantity"]

            if le["action"] == "BUY":
                # Long position: value is what we'd get if we sold now
                current_value += premium
            else:
                # Short position: value is negative (what we'd pay to close)
                current_value -= premium

        # Net P&L = Entry credit/debit + Current value
        # For BUY: entry_value is negative, current_value is positive → P&L positive if price went up
        # For SELL: entry_value is positive, current_value is negative → P&L positive if price went down
        net_pnl = entry_value + current_value

        pnl_curve.append({
            "timestamp": ts.isoformat(),
            "net_pnl": round(net_pnl, 2),
            "spot": spot,
        })

        max_pnl = max(max_pnl, net_pnl)
        min_pnl = min(min_pnl, net_pnl)

    # Get exit prices (last timestamp)
    exit_ts = timestamps[-1]
    exit_prices = price_by_ts[exit_ts]

    # Calculate exit value and leg details
    exit_value = 0.0
    leg_details = []

    for le in leg_entries:
        key = (le["strike_price"], le["option_type"])
        exit_price = exit_prices.get(key, le["entry_price"])

        if le["action"] == "BUY":
            leg_pnl = (exit_price - le["entry_price"]) * le["quantity"]
            exit_value += exit_price * le["quantity"]
        else:
            leg_pnl = (le["entry_price"] - exit_price) * le["quantity"]
            exit_value -= exit_price * le["quantity"]

        leg_details.append({
            "strike_price": le["strike_price"],
            "option_type": le["option_type"],
            "action": le["action"],
            "lots": le["lots"],
            "quantity": le["quantity"],
            "entry_price": round(le["entry_price"], 2),
            "exit_price": round(exit_price, 2),
            "leg_pnl": round(leg_pnl, 2),
        })

    gross_pnl = entry_value + exit_value

    # Calculate commissions
    total_lots = sum(le["lots"] for le in leg_entries)
    total_quantity = sum(le["quantity"] for le in leg_entries)

    # Entry turnover
    entry_buy_turnover = sum(
        le["entry_price"] * le["quantity"]
        for le in leg_entries if le["action"] == "BUY"
    )
    entry_sell_turnover = sum(
        le["entry_price"] * le["quantity"]
        for le in leg_entries if le["action"] == "SELL"
    )

    # Exit turnover (opposite of entry)
    exit_sell_turnover = sum(
        exit_prices.get((le["strike_price"], le["option_type"]), le["entry_price"]) * le["quantity"]
        for le in leg_entries if le["action"] == "BUY"
    )
    exit_buy_turnover = sum(
        exit_prices.get((le["strike_price"], le["option_type"]), le["entry_price"]) * le["quantity"]
        for le in leg_entries if le["action"] == "SELL"
    )

    total_buy_turnover = entry_buy_turnover + exit_buy_turnover
    total_sell_turnover = entry_sell_turnover + exit_sell_turnover

    slab = _get_slab(db, 0)
    num_orders = len(legs) * 2  # Entry + Exit for each leg
    charges = _calculate_charges(num_orders, total_sell_turnover, total_buy_turnover, slab)

    net_pnl = gross_pnl - charges["total_charges"]

    summary = {
        "net_pnl": round(net_pnl, 2),
        "gross_pnl": round(gross_pnl, 2),
        "total_charges": charges["total_charges"],
        "max_pnl": round(max_pnl, 2),
        "min_pnl": round(min_pnl, 2),
        "entry_value": round(entry_value, 2),
        "exit_value": round(exit_value, 2),
        "lots_total": total_lots,
        "quantity_total": total_quantity,
    }

    return {
        "summary": summary,
        "pnl_curve": pnl_curve,
        "leg_details": leg_details,
        "charges_breakdown": charges,
    }
