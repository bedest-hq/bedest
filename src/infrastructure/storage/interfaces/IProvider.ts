/** An inclusive byte range of an object, as in an HTTP Range request. */
export interface IByteRange {
  start: number;
  end: number;
}

/** A stored object, streamed (never buffered in memory) [BUG-18]. */
export interface IStoredObject {
  stream: ReadableStream<Uint8Array>;
  /** Bytes in `stream`, when the backend reports it. */
  contentLength?: number;
  contentType?: string;
  etag?: string;
  /** Set when `stream` is only a part of the object of `size` bytes. */
  range?: IByteRange & { size: number };
}

/** Size and type of a stored object, without its content [FEAT-12]. */
export interface IObjectHead {
  contentLength: number;
  contentType?: string;
}

export interface IProvider {
  /** Throws when the backend is not usable (readiness probe). */
  healthCheck(): Promise<void>;
  upload(
    key: string,
    body: Buffer | ArrayBuffer,
    contentType: string,
  ): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * null when the object does not exist; other failures throw [BUG-18].
   * With `range` a provider returns that part and sets `range` on the
   * result; one that cannot may ignore it and return the whole object.
   */
  download(key: string, range?: IByteRange): Promise<IStoredObject | null>;
  /** Size and type only; null when the object does not exist [FEAT-12]. */
  head(key: string): Promise<IObjectHead | null>;
  getUploadUrl?(
    key: string,
    contentType: string,
    contentLength: number,
    expiresIn?: number,
  ): Promise<string>;
  getDownloadUrl?(key: string, expiresIn?: number): Promise<string>;
}
