import { request } from "node:https";
import {
  HttpDirectoryClient as PortableHttpDirectoryClient, DirectoryHttpError, decodeDirectoryJson,
  type DirectoryRequest, type HttpDirectoryOptions as PortableOptions,
} from "./httpDirectory.js";

export interface HttpDirectoryOptions extends PortableOptions {
  readonly tlsCa?: string | Buffer;
}

function nodeDirectoryRequest(tlsCa: string | Buffer | undefined): DirectoryRequest {
  return (url, method, headers, json) => new Promise((resolve, reject) => {
    if (json) headers["Content-Length"] = String(Buffer.byteLength(json));
    const req = request(url, {
      method, headers, ca: tlsCa, minVersion: "TLSv1.3", signal: AbortSignal.timeout(10_000),
    }, (response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > 128 * 1024) {
            response.destroy();
            throw new Error("Directory response exceeded the size limit");
          }
          chunks.push(chunk);
        }
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) throw new DirectoryHttpError(method, status);
        resolve(decodeDirectoryJson(Buffer.concat(chunks).toString("utf8")));
      })().catch(reject);
    });
    req.on("error", reject);
    req.end(json);
  });
}

export class HttpDirectoryClient extends PortableHttpDirectoryClient {
  public constructor(options: HttpDirectoryOptions) {
    super({ ...options, request: options.request ?? nodeDirectoryRequest(options.tlsCa) });
  }
}
