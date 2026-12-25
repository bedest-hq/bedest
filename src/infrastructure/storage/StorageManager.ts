import { EErrorCode } from "@/common/enums/EErrorCode";
import { UtilHttp } from "@/common/utils/UtilHttp";
import EnvManager from "../env/EnvManager";
import { logger } from "../logger/logger";

import {
  IByteRange,
  IObjectHead,
  IProvider,
  IStoredObject,
} from "./interfaces/IProvider";
import { ProviderLocal } from "./providers/ProviderLocal";
import { ProviderS3 } from "./providers/ProviderS3";

class StorageManager {
  private resolved: IProvider | null | undefined;

  /** Chosen from the environment on first use, never at import [QLT-01]. */
  private get activeProvider(): IProvider | null {
    if (this.resolved === undefined) {
      this.resolved = StorageManager.fromEnv();
    }
    return this.resolved;
  }

  private set activeProvider(provider: IProvider | null) {
    this.resolved = provider;
  }

  private static fromEnv(): IProvider | null {
    const env = EnvManager.get();

    if (
      env.S3_BUCKET &&
      env.S3_REGION &&
      env.S3_ACCESS_KEY &&
      env.S3_SECRET_KEY
    ) {
      logger.info("S3 Storage Provider enabled.");
      return new ProviderS3();
    }
    if (env.LOCAL_STORAGE_PATH) {
      logger.info("Local Storage Provider enabled.");
      return new ProviderLocal(env.LOCAL_STORAGE_PATH);
    }
    logger.warn("No storage providers configured! File uploads will fail.");
    return null;
  }

  /** Whether the active provider can issue presigned URLs [BUG-04]. */
  supportsPresign(): boolean {
    return Boolean(
      this.activeProvider?.getUploadUrl && this.activeProvider.getDownloadUrl,
    );
  }

  private static notImplemented() {
    return UtilHttp.fail(501, {
      code: EErrorCode.PRESIGN_UNSUPPORTED,
      message: "The active storage provider does not support presigned URLs",
    });
  }

  /** Test hook: swap the provider; returns a function restoring the old one. */
  useProviderForTesting(provider: IProvider | null) {
    const previous = this.activeProvider;
    this.activeProvider = provider;
    return () => {
      this.activeProvider = previous;
    };
  }

  /** Readiness probe: throws when the configured provider is unusable. */
  async healthCheck(): Promise<"ok" | "disabled"> {
    if (!this.activeProvider) {
      return "disabled";
    }
    await this.activeProvider.healthCheck();
    return "ok";
  }

  async upload(
    key: string,
    body: Buffer | ArrayBuffer,
    contentType: string,
  ): Promise<void> {
    if (!this.activeProvider) {
      throw UtilHttp.fail(503);
    }
    await this.activeProvider.upload(key, body, contentType);
  }

  async delete(key: string): Promise<void> {
    if (!this.activeProvider) {
      return;
    }
    await this.activeProvider.delete(key);
  }

  /** The object, or only `range` of it when the provider supports ranges. */
  async download(
    key: string,
    range?: IByteRange,
  ): Promise<IStoredObject | null> {
    if (!this.activeProvider) {
      throw UtilHttp.fail(503);
    }
    return await this.activeProvider.download(key, range);
  }

  /** Size and type of an object; null when it does not exist [FEAT-12]. */
  async head(key: string): Promise<IObjectHead | null> {
    if (!this.activeProvider) {
      throw UtilHttp.fail(503);
    }
    return await this.activeProvider.head(key);
  }

  async getUploadUrl(
    key: string,
    contentType: string,
    contentLength: number,
    expiresIn = 300,
  ): Promise<string> {
    if (!this.activeProvider) {
      throw UtilHttp.fail(503);
    }
    // No fake URLs pointing at routes that do not exist [BUG-04].
    if (!this.activeProvider.getUploadUrl) {
      throw StorageManager.notImplemented();
    }
    return await this.activeProvider.getUploadUrl(
      key,
      contentType,
      contentLength,
      expiresIn,
    );
  }

  async getDownloadUrl(key: string, expiresIn = 300): Promise<string> {
    if (!this.activeProvider) {
      throw UtilHttp.fail(503);
    }
    if (!this.activeProvider.getDownloadUrl) {
      throw StorageManager.notImplemented();
    }
    return await this.activeProvider.getDownloadUrl(key, expiresIn);
  }
}

export default new StorageManager();
