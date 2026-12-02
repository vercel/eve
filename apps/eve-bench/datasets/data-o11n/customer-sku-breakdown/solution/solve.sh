#!/bin/sh
set -eu
node /solution/reference-solution.mjs customer-sku-breakdown > /app/answer.json
