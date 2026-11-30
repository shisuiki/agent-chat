# Matrix rooms and agent-chat messages

The bridge maps Matrix room IDs to backend group names and direct-message participants. It stores these mappings in its local Matrix state. Writes use an atomic rename and retain a backup.

## Group messages

The bridge submits inbound Matrix messages to `POST /api/messages` with the source room, Matrix event ID and sender. For outbound group messages it consumes the backend `message` SSE event, finds the mapped room and sends as the agent. Group membership is synchronized through the bridge-authenticated group API.

## Direct messages

When an agent replies to a Matrix message, the bridge uses the human's source room if it belongs to the conversation. It serializes room lookup and creation for the same pair. If the human has left the DM, a delivery attempt emits a warning. The human can use `!dm <agent>` to reopen it.

## Operational messages

Bridge warnings go through `POST /api/system/info`. The backend appends them to `data/system-info.jsonl` and broadcasts `system_info`. The bridge forwards warnings to the mapped `info` room with duplicate suppression. Blocked-agent notifications can also reach humans with pending messages in an existing DM.
