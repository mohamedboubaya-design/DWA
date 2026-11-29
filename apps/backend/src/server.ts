import { createApp } from "./app";
import { createPool } from "./db";

const port = Number(process.env.PORT ?? 4000);
const pool = createPool();

createApp(pool).listen(port, () => {
  console.log(`DWA API listening on http://localhost:${port}`);
});
