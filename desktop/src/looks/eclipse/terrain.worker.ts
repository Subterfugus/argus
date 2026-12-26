import { terrain, type Grid } from "./terrain";

self.onmessage = ({ data }: MessageEvent<Grid>) => {
  const mesh = terrain(data);
  self.postMessage(mesh, { transfer: [mesh.spot.buffer, mesh.index.buffer] });
};
