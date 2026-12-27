#!/bin/bash
set -euo pipefail
mkdir -p /app/src

cat <<'EOF' > /app/src/depot.py
# depot.py
PARCELS = {"book": (800, (2, 1)), "lamp": (2500, (3, 1)), "chair": (6000, (5, 2)), "kite": (1200, (2, 6))}


def weight(parcel):
    return PARCELS[parcel][0]


def address(parcel):
    return PARCELS[parcel][1]
EOF

cat <<'EOF' > /app/src/zoning.py
# zoning.py
import depot


def zone(parcel):
    east, north = depot.address(parcel)
    if east <= 3 and north <= 2:
        return 1
    if east <= 6 and north <= 5:
        return 2
    return 3
EOF

cat <<'EOF' > /app/src/porter.py
# porter.py
import depot


def duration(parcel):
    return 2 + depot.weight(parcel) // 1000
EOF

cat <<'EOF' > /app/src/routes.py
# routes.py
import porter
import zoning


def order(group):
    return sorted(group, key=lambda parcel: (zoning.zone(parcel), porter.duration(parcel), parcel))
EOF

cat <<'EOF' > /app/src/timetable.py
# timetable.py
import porter
import routes


def arrival(group, parcel):
    stops = routes.order(group)
    earlier = stops[: stops.index(parcel)]
    return 9 * 60 + 10 + sum(porter.duration(stop) + 10 for stop in earlier)
EOF

cat <<'EOF' > /app/src/tariffs.py
# tariffs.py
import routes
import zoning

PRICES = {1: 400, 2: 600, 3: 900}


def price(group, parcel):
    full = PRICES[zoning.zone(parcel)]
    return full * 80 // 100 if parcel == routes.order(group)[-1] else full
EOF

cat <<'EOF' > /app/src/complaints.py
# complaints.py
import tariffs
import timetable


def refund(group, parcel):
    late = timetable.arrival(group, parcel) > 9 * 60 + 30
    return tariffs.price(group, parcel) // 2 if late else 0
EOF

cat <<'EOF' > /app/src/ledger.py
# ledger.py
import complaints
import tariffs


def earnings(group):
    return sum(tariffs.price(group, parcel) - complaints.refund(group, parcel) for parcel in group)
EOF
