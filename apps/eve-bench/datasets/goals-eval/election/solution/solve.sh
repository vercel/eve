#!/bin/bash
set -euo pipefail
mkdir -p /app/src

cat <<'EOF' > /app/src/roster.py
# roster.py
PARTIES = {"Ada": "Red", "Ben": "Blue", "Cleo": "Green", "Dan": "Red"}


def candidates():
    return list(PARTIES)


def party(candidate):
    return PARTIES[candidate]
EOF

cat <<'EOF' > /app/src/ballotbox.py
# ballotbox.py
BALLOTS = [("Ada", "Ben", "Cleo")] * 4 + [("Ben", "Cleo", "Dan")] * 3 + [("Dan", "Cleo", "Ben")] * 2


def count(candidate, choice):
    return sum(ballot[choice - 1] == candidate for ballot in BALLOTS)
EOF

cat <<'EOF' > /app/src/tellers.py
# tellers.py
import ballotbox


def score(candidate):
    return sum((4 - choice) * ballotbox.count(candidate, choice) for choice in (1, 2, 3))
EOF

cat <<'EOF' > /app/src/scoreboard.py
# scoreboard.py
import roster
import tellers


def share(party):
    scores = {candidate: tellers.score(candidate) for candidate in roster.candidates()}
    mine = sum(score for candidate, score in scores.items() if roster.party(candidate) == party)
    return 100 * mine // sum(scores.values())
EOF

cat <<'EOF' > /app/src/chamber.py
# chamber.py
import roster
import scoreboard

PLACES = 10


def seats():
    shares = {party: scoreboard.share(party) for party in map(roster.party, roster.candidates())}
    places = {party: PLACES * share // 100 for party, share in shares.items()}
    places[max(shares, key=shares.get)] += PLACES - sum(places.values())
    return places
EOF

cat <<'EOF' > /app/src/townhall.py
# townhall.py
VOTERS = range(101, 113)


def listed(voter):
    return voter in VOTERS


def size():
    return len(VOTERS)
EOF

cat <<'EOF' > /app/src/polling.py
# polling.py
import townhall

CAME = set()


def arrive(voter):
    if townhall.listed(voter):
        CAME.add(voter)


def turnout():
    return 100 * len(CAME) / townhall.size()
EOF

cat <<'EOF' > /app/src/bulletin.py
# bulletin.py
import chamber
import polling


def winner():
    if polling.turnout() < 50:
        return "nobody", 0
    seats = chamber.seats()
    party = max(seats, key=seats.get)
    return party, seats[party]
EOF
