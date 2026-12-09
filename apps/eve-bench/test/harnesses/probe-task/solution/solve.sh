#!/bin/sh
printf 'probe-ok\n' > /app/probe.txt && env | sort > /app/probe-env.txt
