import QRCode from "../vendor/qr/index.js";

export function drawInvite(canvas: HTMLCanvasElement, link: string) {
  const qr = new QRCode(0, 1); // Automatic version, L correction.
  qr.addData(link);
  qr.make();
  const modules = qr.getModuleCount();
  const scale = 4;
  canvas.width = canvas.height = (modules + 8) * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "black";
  for (let row = 0; row < modules; row++) {
    for (let col = 0; col < modules; col++) {
      if (qr.isDark(row, col)) ctx.fillRect((col + 4) * scale, (row + 4) * scale, scale, scale);
    }
  }
}
