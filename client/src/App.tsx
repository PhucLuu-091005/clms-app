import { formatCoordinates } from "./format";

export function App() {
  return (
    <main>
      <h1>CLMS</h1>
      <p>{formatCoordinates(10.77689, 106.70081)}</p>
    </main>
  );
}
