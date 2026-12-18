#!/bin/sh
# Automates AC-S3: docker compose up starts the API with generated credentials
# and initialized storage, serves the full manual guest flow, and preserves
# credentials/state across a container restart.
set -eu

API_PORT="${API_PORT:-3100}"
export API_PORT
BASE_URL="http://127.0.0.1:${API_PORT}"

cleanup() {
  docker compose down -v >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

json_path() {
  path="$1"
  node -e '
    let input = "";
    process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
      let value = JSON.parse(input);
      for (const key of process.argv[1].split(".")) value = value[key];
      if (value === undefined || value === null) process.exit(1);
      console.log(typeof value === "object" ? JSON.stringify(value) : String(value));
    });
  ' "$path"
}

wait_healthy() {
  i=0
  while [ "$i" -lt 60 ]; do
    state=$(docker inspect --format '{{.State.Health.Status}}' booking-confirmation-delivery-api-1 2>/dev/null || echo starting)
    if [ "$state" = "healthy" ]; then
      return 0
    fi
    if [ "$state" = "unhealthy" ]; then
      echo "Compose service became unhealthy" >&2
      docker compose logs --no-color >&2 || true
      return 1
    fi
    i=$((i + 1))
    sleep 1
  done
  echo "Timed out waiting for compose health" >&2
  docker compose logs --no-color >&2 || true
  return 1
}

echo "Starting docker compose project on port ${API_PORT}..."
docker compose up -d --build
wait_healthy
echo "Service is healthy."

API_KEY="$(docker compose exec -T api sh -c 'grep ^API_KEY= /app/data/.env | cut -d= -f2' | tr -d '\r')"
[ -n "$API_KEY" ] || { echo "Generated API key not found" >&2; exit 1; }
echo "Generated API key found in persisted volume (length ${#API_KEY})."

docker compose exec -T api test -f /app/data/state.json
echo "Initialized storage found in persisted volume."

CREATE="$(curl -fsS -X POST "${BASE_URL}/bookings" \
  -H 'Content-Type: application/json' \
  -d '{"reservationId":"res-compose-smoke","guest":"compose-smoke@example.com"}')"
BOOKING_ID="$(printf '%s' "$CREATE" | json_path booking.id)"
if printf '%s' "$CREATE" | grep -q 'confirmationCode'; then
  echo "POST /bookings leaked confirmationCode in its response" >&2
  exit 1
fi
echo "Created booking ${BOOKING_ID} (confirmation code omitted from POST response)."

i=0
DELIVERY_ID=""
CODE=""
while [ "$i" -lt 30 ]; do
  RESULT="$(docker compose exec -T api node -e '
    const state = require("/app/data/state.json");
    const booking = state.bookings[process.argv[1]];
    const delivery = Object.values(state.deliveries).find(
      (entry) => entry.bookingId === process.argv[1],
    );
    if (booking && delivery && delivery.state === "SENT" && state.guestInbox[delivery.id]) {
      process.stdout.write(booking.confirmationCode + " " + delivery.id);
    }
  ' "$BOOKING_ID" 2>/dev/null | tr -d "\r")"
  if [ -n "$RESULT" ]; then
    CODE="${RESULT%% *}"
    DELIVERY_ID="${RESULT#* }"
    break
  fi
  i=$((i + 1))
  sleep 1
done
[ -n "$DELIVERY_ID" ] || { echo "Manual-mode delivery did not reach SENT" >&2; exit 1; }
echo "Manual-mode delivery ${DELIVERY_ID} stored and SENT with code ${CODE}."

FOUND="$(curl -fsS "${BASE_URL}/${CODE}")"
FOUND_CODE="$(printf '%s' "$FOUND" | json_path confirmationCode)"
FOUND_RESERVATION="$(printf '%s' "$FOUND" | json_path reservationId)"
[ "$FOUND_CODE" = "$CODE" ] || { echo "GET /:code returned wrong booking" >&2; exit 1; }
[ "$FOUND_RESERVATION" = "res-compose-smoke" ] || { echo "GET /:code missing flat reservationId" >&2; exit 1; }
echo "Headerless GET /:code returned flat booking details."

curl -fsS "${BASE_URL}/health" | json_path status >/dev/null
curl -fsS -o /dev/null "${BASE_URL}/docs"
echo "Health and Swagger UI are reachable."

ACK="$(curl -fsS -X POST "${BASE_URL}/deliveries/${DELIVERY_ID}/ack")"
ACK_STATE="$(printf '%s' "$ACK" | json_path state)"
[ "$ACK_STATE" = "ACKED" ] || { echo "ACK did not transition to ACKED" >&2; exit 1; }
echo "HTTP ACK transitioned delivery to ACKED."

docker compose restart >/dev/null
wait_healthy
API_KEY_AFTER="$(docker compose exec -T api sh -c 'grep ^API_KEY= /app/data/.env | cut -d= -f2' | tr -d '\r')"
[ "$API_KEY" = "$API_KEY_AFTER" ] || { echo "Credentials changed across restart" >&2; exit 1; }
curl -fsS "${BASE_URL}/${CODE}" | json_path confirmationCode >/dev/null
docker compose exec -T api node -e '
  const state = require("/app/data/state.json");
  const bookings = Object.keys(state.bookings).length;
  const deliveries = Object.keys(state.deliveries).length;
  const delivery = Object.values(state.deliveries)[0];
  const inbox = Object.keys(state.guestInbox).length;
  if (bookings !== 1 || deliveries !== 1 || inbox !== 1 || delivery.state !== "ACKED") {
    console.error(JSON.stringify({ bookings, deliveries, inbox, state: delivery.state }));
    process.exit(1);
  }
'
echo "Restart preserved credentials and ACKED state. Compose smoke test passed."
