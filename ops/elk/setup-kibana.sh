#!/usr/bin/env bash
# Creates the "ReportFlow logs" data view in Kibana, so Discover and Lens can use it.
# Run after: docker compose -f docker-compose.yml -f docker-compose.elk.yml up --build
set -euo pipefail
KIBANA="${KIBANA_URL:-http://localhost:5601}"

echo "Waiting for Kibana at $KIBANA ..."
until curl -s "$KIBANA/api/status" | grep -q '"level":"available"'; do sleep 5; done

curl -s -X POST "$KIBANA/api/data_views/data_view" \
  -H 'kbn-xsrf: true' -H 'Content-Type: application/json' \
  -d '{"data_view":{"title":"reportflow-logs-*","name":"ReportFlow logs","timeFieldName":"@timestamp"}}' >/dev/null

echo "Done. Open $KIBANA/app/discover and pick the \"ReportFlow logs\" data view."
echo "Try these searches:"
echo "  app.event : \"job.done\"                 every finished report, with app.durationMs and app.rowCount"
echo "  app.traceId : \"<a trace id>\"           one report from API request to worker to insights"
echo "  app.level : \"error\" or app.level : \"warn\""
