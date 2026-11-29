"use client";

import { useTranslations } from "next-intl";
import { ui } from "@/lib/ui";
import LocationPicker from "@/components/onboarding/location-picker";
import type { MapPlace } from "@/lib/google-maps";

/**
 * A place typed in by hand, for anywhere the map doesn't know: a small
 * grocery, a pharmacy, someone's home. Its name, the area (from the list:
 * it decides which riders get the order), a landmark, a note and a phone.
 * No map and no coordinates.
 */
export default function ManualPlaceFields({
  kind,
  value,
  onChange,
  ride = false,
}: {
  kind: "pickup" | "dropoff";
  value: MapPlace;
  onChange: (patch: Partial<MapPlace>) => void;
  ride?: boolean;
}) {
  const t = useTranslations("PlacePicker");
  const pickup = kind === "pickup";
  const showPhone = !(ride && !pickup);
  const phoneLabel = ride ? t("passengerPhone") : pickup ? t("contactPhone") : t("recipientPhone");
  return (
    <div className="flex flex-col gap-3">
      <label className="flex flex-col gap-1">
        <span className={ui.label}>{t("manualName")}</span>
        <input
          dir="auto"
          maxLength={160}
          className={ui.input}
          value={value.name}
          onChange={(e) => onChange({ name: e.target.value })}
          placeholder={pickup && !ride ? t("manualNamePlaceholder") : t("manualHomePlaceholder")}
        />
      </label>

      <div className="flex flex-col gap-1">
        <span className={ui.label}>{t("manualArea")}</span>
        {/* Functional patches: picking an area sets the governorate and then the district in one go. */}
        <LocationPicker
          governorateId={value.governorateId ?? null}
          districtId={value.districtId ?? null}
          areaId={value.areaId ?? null}
          detail=""
          showDetail={false}
          onGovernorate={(id) => onChange({ governorateId: id, districtId: null, areaId: null })}
          onArea={(districtId, areaId) => onChange({ districtId, areaId })}
          onDetail={() => {}}
        />
      </div>

      <label className="flex flex-col gap-1">
        <span className={ui.label}>{t("manualLandmark")}</span>
        <input dir="auto" maxLength={160} className={ui.input} value={value.landmark ?? ""} onChange={(e) => onChange({ landmark: e.target.value })} placeholder={t("manualLandmarkPlaceholder")} />
      </label>

      <label className="flex flex-col gap-1">
        <span className={ui.label}>{t("manualInstructions")}</span>
        <textarea
          dir="auto"
          rows={2}
          maxLength={500}
          className={ui.input}
          value={value.instructions}
          onChange={(e) => onChange({ instructions: e.target.value })}
          placeholder={ride ? (pickup ? t("ridePickupNotePlaceholder") : t("rideDropoffNotePlaceholder")) : pickup ? t("pickupNotePlaceholder") : t("dropoffNotePlaceholder")}
        />
      </label>

      {showPhone && (
        <label className="flex flex-col gap-1">
          <span className={ui.label}>{phoneLabel}</span>
          <input type="tel" inputMode="tel" maxLength={30} autoComplete="off" className={ui.input} value={value.contactPhone} onChange={(e) => onChange({ contactPhone: e.target.value })} />
        </label>
      )}
      <p className="-mt-1 text-xs text-muted">{t("manualHint")}</p>
    </div>
  );
}
