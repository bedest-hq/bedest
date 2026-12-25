import EnvManager from "@/infrastructure/env/EnvManager";
import { EErrorCode } from "@/common/enums/EErrorCode";
import { UtilHttp } from "@/common/utils/UtilHttp";
import { SStorage } from "../schemas/SStorage";

import { and, eq, lt, type SQL } from "drizzle-orm";
import { logger } from "@/infrastructure/logger/logger";
import { UtilDbReferences } from "@/infrastructure/database/UtilDbReferences";
import StorageManager from "@/infrastructure/storage/StorageManager";
import {
  IApp,
  ITenantApp,
  ITenantUserApp,
  ServiceBaseTenant,
  UtilTenantScope,
} from "bedest-core";
import { EUserRole } from "@f/user/enums/EUserRole";
import { STenant } from "@f/tenant/schemas/STenant";
import { EStorageStatus } from "../enums/EStorageStatus";
import { STORAGE_NAME_MAX } from "../validations/VStorageInput";
import { storageExtensionFor, UtilStorage } from "../utils/UtilStorage";

/** type/subtype without parameters, lower case (Image/PNG; x=y is image/png). */
const mediaTypeOf = (contentType: string | undefined) =>
  (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

/** Largest presigned upload; the direct limit unless configured. */
const presignMaxBytes = () =>
  EnvManager.get().STORAGE_PRESIGN_MAX_BYTES ?? UtilStorage.maxBytes();

class ServiceStorage extends ServiceBaseTenant<typeof SStorage, string> {
  constructor() {
    super(SStorage);
  }

  /** Only READY files are ever listed or served [SEC-10]. */
  protected override getFilters(c: ITenantApp, id?: string): SQL[] {
    return [
      ...super.getFilters(c, id),
      eq(SStorage.status, EStorageStatus.READY),
    ];
  }

  /** Hard-deletes a row that never became READY (its object never existed). */
  private async discardPending(c: ITenantUserApp, id: string) {
    await UtilTenantScope.tenantScope(c, (tx) =>
      tx
        .delete(SStorage)
        .where(
          and(eq(SStorage.id, id), eq(SStorage.status, EStorageStatus.PENDING)),
        ),
    );
  }

  /**
   * Row first (PENDING), then the object, then READY [BUG-03]: a failed
   * object write removes the row, a failed row insert never writes an
   * object. The key extension comes from the MIME type, not the file name.
   */
  async upload(
    c: ITenantUserApp,
    file: File,
    options: { isPublic?: boolean } = {},
  ) {
    // storage_files.name is varchar(255): refuse before writing anything [QLT-11].
    if (file.name.length > STORAGE_NAME_MAX) {
      throw UtilHttp.fail(400, {
        code: EErrorCode.FILE_NAME_TOO_LONG,
        message: `File name is longer than ${STORAGE_NAME_MAX} characters`,
      });
    }
    const key = `${c.tenantId}/${crypto.randomUUID()}.${storageExtensionFor(file.type)}`;

    const res = await super.create(c, {
      name: file.name,
      key: key,
      mimeType: file.type,
      size: file.size,
      status: EStorageStatus.PENDING,
      uploadedBy: c.session.userId,
      isPublic: options.isPublic ?? false,
    });

    try {
      await StorageManager.upload(key, await file.arrayBuffer(), file.type);
    } catch (err) {
      await this.discardPending(c, res.id);
      throw err;
    }

    await UtilTenantScope.tenantScope(c, (tx) =>
      tx
        .update(SStorage)
        .set({ status: EStorageStatus.READY })
        .where(eq(SStorage.id, res.id)),
    );

    return { id: res.id, key: key };
  }

  /**
   * A file of the caller's tenant; `range` is the request's Range header.
   * Needs no session, so a feature with its own access rule (e.g. a share
   * link) can serve files through it.
   */
  async get(c: ITenantApp, id: string, range?: string | null) {
    const fileRecord = await super.getById(c, id, {
      key: SStorage.key,
      mimeType: SStorage.mimeType,
      name: SStorage.name,
      size: SStorage.size,
    });
    return await this.open(fileRecord, range);
  }

  /**
   * A file its owner made public, for visitors without a session. System
   * scope: the visitor has no tenant, so the query itself admits only READY
   * public files of an active tenant.
   */
  async getPublic(c: IApp, id: string, range?: string | null) {
    const [fileRecord] = await UtilTenantScope.systemScope(c.db, (tx) =>
      tx
        .select({
          key: SStorage.key,
          mimeType: SStorage.mimeType,
          name: SStorage.name,
          size: SStorage.size,
        })
        .from(SStorage)
        .innerJoin(STenant, eq(STenant.id, SStorage.tenantId))
        .where(
          and(
            eq(SStorage.id, id),
            eq(SStorage.isPublic, true),
            eq(SStorage.status, EStorageStatus.READY),
            eq(SStorage.isDeleted, false),
            eq(STenant.isDeleted, false),
          ),
        )
        .limit(1),
    );
    if (!fileRecord) {
      throw UtilHttp.fail(404, {
        code: EErrorCode.FILE_NOT_FOUND,
        message: "File not found",
      });
    }
    return await this.open(fileRecord, range);
  }

  private async open<T extends { key: string; size: number }>(
    metadata: T,
    range?: string | null,
  ) {
    // Streamed from the provider; a missing object is a 404 [BUG-18].
    const object = await StorageManager.download(
      metadata.key,
      UtilStorage.parseRange(range, metadata.size),
    );
    if (!object) {
      throw UtilHttp.fail(404, {
        code: EErrorCode.FILE_NOT_FOUND,
        message: "File content not found",
      });
    }
    return { object, metadata };
  }

  /**
   * Only the uploader or an ADMIN/SYSTEM user may delete a file, and never
   * while another row references it (avatar, logo, …) [SEC-26]. Files from before
   * SEC-26 have no uploader: only ADMIN/SYSTEM can delete those.
   */
  async remove(c: ITenantUserApp, id: string) {
    const file = await super.getById(c, id, {
      uploadedBy: SStorage.uploadedBy,
    });

    this.assertCanManage(c, file.uploadedBy, "delete this file");

    if (await this.isReferenced(c, id)) {
      throw UtilHttp.fail(409, {
        code: EErrorCode.FILE_IN_USE,
        message: "File is in use",
      });
    }

    // Soft delete only; the object is removed by the purge job [BUG-03].
    return await super.remove(c, id);
  }

  /**
   * A file may be referenced (avatar, logo) only by its own tenant and only
   * once it is READY [SEC-27]. Foreign keys are not subject to RLS, so the
   * lookup runs in a tenant scope bound to `tenantId` (never a bypass):
   * another tenant's file is 404, a pending one 400. Call it with the
   * top-level database handle, not inside another scope.
   */
  async assertAttachable(c: IApp, tenantId: string, fileId: string) {
    const [file] = await UtilTenantScope.tenantScope(
      { db: c.db, nowDatetime: c.nowDatetime, tenantId },
      (tx) =>
        tx
          .select({ status: SStorage.status })
          .from(SStorage)
          .where(
            and(
              eq(SStorage.id, fileId),
              eq(SStorage.tenantId, tenantId),
              eq(SStorage.isDeleted, false),
            ),
          )
          .limit(1),
    );
    if (!file) {
      throw UtilHttp.fail(404, {
        code: EErrorCode.FILE_NOT_FOUND,
        message: "File not found",
      });
    }
    if (file.status !== EStorageStatus.READY) {
      throw UtilHttp.fail(400, {
        code: EErrorCode.FILE_NOT_READY,
        message: "File is not ready",
      });
    }
  }

  private assertCanManage(
    c: ITenantUserApp,
    uploadedBy: string | null,
    action: string,
  ) {
    const privileged =
      c.session.isSuperUser || c.session.role === EUserRole.ADMIN;
    if (!privileged && uploadedBy !== c.session.userId) {
      throw UtilHttp.fail(403, {
        code: EErrorCode.FILE_NOT_YOURS,
        message: `Only the uploader or an admin can ${action}`,
      });
    }
  }

  /** Shares a file with everyone, or makes it private again (uploader or ADMIN/SYSTEM). */
  async setPublic(c: ITenantUserApp, id: string, isPublic: boolean) {
    const file = await super.getById(c, id, {
      uploadedBy: SStorage.uploadedBy,
    });
    this.assertCanManage(c, file.uploadedBy, "change this file");
    return await super.update(c, id, { isPublic });
  }

  /**
   * Whether any row points at the file through a foreign key, in the
   * template's tables or in ones the application added. System scope:
   * references from any tenant count.
   */
  private async isReferenced(c: IApp, id: string): Promise<boolean> {
    return await UtilTenantScope.systemScope(c.db, async (tx) =>
      UtilDbReferences.exists(tx, await UtilDbReferences.of(tx, SStorage), id),
    );
  }

  /**
   * Hard-deletes the row and its object together: the row first, so a
   * foreign key that still holds it fails before the object is touched, and
   * a failed object delete rolls the row back for the next run.
   */
  private async purge(c: IApp, row: { id: string; key: string }, job: string) {
    try {
      await UtilTenantScope.systemScope(c.db, async (tx) => {
        await tx.delete(SStorage).where(eq(SStorage.id, row.id));
        await StorageManager.delete(row.key);
      });
      return true;
    } catch (err) {
      logger.warn({ err, id: row.id }, `${job}: file delete failed`);
      return false;
    }
  }

  async presignUpload(
    c: ITenantUserApp,
    data: {
      name: string;
      mimeType: string;
      size: number;
      isPublic?: boolean;
    },
  ) {
    // Fail before creating any row when presigning is unsupported [BUG-04].
    if (!StorageManager.supportsPresign()) {
      throw UtilHttp.fail(501, {
        code: EErrorCode.PRESIGN_UNSUPPORTED,
        message: "The active storage provider does not support presigned URLs",
      });
    }
    // Same allowlist as direct uploads [SEC-10]; the size may differ.
    if (!UtilStorage.allowedTypes().includes(data.mimeType)) {
      throw UtilHttp.fail(400, {
        code: EErrorCode.FILE_TYPE_NOT_ALLOWED,
        message: `File type ${data.mimeType} is not allowed`,
      });
    }
    const maxBytes = presignMaxBytes();
    if (data.size > maxBytes) {
      throw UtilHttp.fail(400, {
        code: EErrorCode.FILE_TOO_LARGE,
        message: `File exceeds the maximum size of ${maxBytes} bytes`,
      });
    }

    const key = `${c.tenantId}/${crypto.randomUUID()}.${storageExtensionFor(data.mimeType)}`;

    // The row stays PENDING (never served) until the upload is finalized.
    const res = await super.create(c, {
      name: data.name,
      key: key,
      mimeType: data.mimeType,
      size: data.size,
      status: EStorageStatus.PENDING,
      uploadedBy: c.session.userId,
      isPublic: data.isPublic ?? false,
    });

    const uploadUrl = await StorageManager.getUploadUrl(
      key,
      data.mimeType,
      data.size,
    );

    return { uploadUrl, key, id: res.id };
  }

  /**
   * Finalizes a presigned upload [FEAT-12] (uploader or ADMIN/SYSTEM):
   * the object must exist with the declared size and type, then the row
   * becomes READY. A mismatch deletes the object and the row (400). No
   * object yet is a 400 that keeps the row, so the client can still PUT
   * while the URL is valid (storage.cleanupPending removes it later).
   * Completing a READY file again is a no-op.
   */
  async complete(
    c: ITenantUserApp,
    id: string,
  ): Promise<{ id: string; status: EStorageStatus.READY }> {
    const [file] = await UtilTenantScope.tenantScope(c, (tx) =>
      tx
        .select({
          key: SStorage.key,
          mimeType: SStorage.mimeType,
          size: SStorage.size,
          status: SStorage.status,
          uploadedBy: SStorage.uploadedBy,
        })
        .from(SStorage)
        .where(
          and(
            eq(SStorage.id, id),
            eq(SStorage.tenantId, c.tenantId),
            eq(SStorage.isDeleted, false),
          ),
        )
        .limit(1),
    );
    if (!file) {
      throw UtilHttp.fail(404, {
        code: EErrorCode.FILE_NOT_FOUND,
        message: "File not found",
      });
    }

    this.assertCanManage(c, file.uploadedBy, "complete this upload");

    if (file.status === EStorageStatus.READY) {
      return { id, status: EStorageStatus.READY };
    }

    const head = await StorageManager.head(file.key);
    if (!head) {
      throw UtilHttp.fail(400, {
        code: EErrorCode.UPLOAD_MISSING,
        message: "The file has not been uploaded yet",
      });
    }

    if (
      head.contentLength !== file.size ||
      mediaTypeOf(head.contentType) !== mediaTypeOf(file.mimeType)
    ) {
      try {
        await StorageManager.delete(file.key);
        await this.discardPending(c, id);
      } catch (err) {
        // The row stays PENDING; storage.cleanupPending retries [FEAT-08].
        logger.warn({ err, id }, "storage.complete: object delete failed");
      }
      throw UtilHttp.fail(400, {
        code: EErrorCode.UPLOAD_MISMATCH,
        message: "The uploaded file does not match the declared size or type",
      });
    }

    await UtilTenantScope.tenantScope(c, (tx) =>
      tx
        .update(SStorage)
        .set({ status: EStorageStatus.READY })
        .where(
          and(eq(SStorage.id, id), eq(SStorage.status, EStorageStatus.PENDING)),
        ),
    );
    return { id, status: EStorageStatus.READY };
  }

  async presignDownload(c: ITenantApp, id: string) {
    const fileRecord = await super.getById(c, id, {
      key: SStorage.key,
    });

    const downloadUrl = await StorageManager.getDownloadUrl(fileRecord.key);
    return { downloadUrl };
  }

  /**
   * Job storage.purgeDeleted [FEAT-08]: for files soft-deleted before
   * `olderThan`, delete the row and its object unless another row (even a
   * soft-deleted one) still references it. A failed delete keeps both for
   * the next run.
   */
  async purgeDeleted(c: IApp, olderThan: Date) {
    const rows = await UtilTenantScope.systemScope(c.db, (tx) =>
      tx
        .select({ id: SStorage.id, key: SStorage.key })
        .from(SStorage)
        .where(
          and(eq(SStorage.isDeleted, true), lt(SStorage.deletedAt, olderThan)),
        ),
    );
    const references = await UtilTenantScope.systemScope(c.db, (tx) =>
      UtilDbReferences.of(tx, SStorage),
    );
    let purged = 0;
    for (const row of rows) {
      const referenced = await UtilTenantScope.systemScope(c.db, (tx) =>
        UtilDbReferences.exists(tx, references, row.id, true),
      );
      if (!referenced && (await this.purge(c, row, "storage.purgeDeleted"))) {
        purged++;
      }
    }
    return { purged };
  }

  /**
   * Job storage.cleanupPending [FEAT-08]: uploads still PENDING after
   * `olderThan` never completed; remove their object (if any) and row.
   */
  async cleanupPending(c: IApp, olderThan: Date) {
    const rows = await UtilTenantScope.systemScope(c.db, (tx) =>
      tx
        .select({ id: SStorage.id, key: SStorage.key })
        .from(SStorage)
        .where(
          and(
            eq(SStorage.status, EStorageStatus.PENDING),
            lt(SStorage.createdAt, olderThan),
          ),
        ),
    );
    let removed = 0;
    for (const row of rows) {
      if (await this.purge(c, row, "storage.cleanupPending")) {
        removed++;
      }
    }
    return { removed };
  }
}

export default new ServiceStorage();
