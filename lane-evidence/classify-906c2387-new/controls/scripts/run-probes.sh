#!/usr/bin/env bash
set -u
SC=/tmp/classify-906c2387-scripts.kVXVzN
for iter in 1 2 3 4 5 6 7 8; do
  "$SC/run-probe.sh" 200 ci "$iter"
  "$SC/run-probe.sh" 200 noci "$iter"
done
for iter in 1 2 3 4; do
  "$SC/run-probe.sh" 100 ci "$iter"
  "$SC/run-probe.sh" 50 ci "$iter"
done
echo "PROBES-DONE $(date -u +%FT%TZ)" >> /tmp/classify-906c2387-evidence.zWRKXf/probe/probe-results.log
