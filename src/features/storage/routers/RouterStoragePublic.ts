import { Elysia, t } from "elysia";
import Context from "@/app/Context";
import ServiceStorage from "../services/ServiceStorage";
import { UtilStorage } from "../utils/UtilStorage";
import { VId } from "bedest-core";

/** Files marked `isPublic`, for visitors without a session. */
export const RouterStoragePublic = new Elysia({
  prefix: "/public/files",
  tags: ["Storage"],
})
  .use(Context.App())
  .get(
    "/:id",
    async ({ params, request, db, nowDatetime }) => {
      const { object, metadata } = await ServiceStorage.getPublic(
        { db, nowDatetime },
        params.id,
        request.headers.get("range"),
      );
      return UtilStorage.publicFileResponse(object, metadata);
    },
    { params: t.Object({ id: VId }) },
  );
