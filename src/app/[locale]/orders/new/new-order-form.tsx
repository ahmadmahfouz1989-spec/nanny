"use client";

import { celebrate } from "@/lib/celebrate";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "@/i18n/navigation";
import { ui } from "@/lib/ui";
import { request } from "@/lib/request";
import LocationPicker from "@/components/onboarding/location-picker";
import MapPlacePicker from "@/components/orders/map-place-picker";
import { emptyMapPlace, mapsEnabled, placePoint, placeReady, type MapPlace } from "@/lib/google-maps";
import { straightLineKm } from "@/lib/place-input";
import { ERRAND_SERVICES, type ErrandService } from "@/lib/validation/errands";
import { NEEDS_DROPOFF } from "@/lib/validation/errand-order";
import { Avatar } from "@/app/[locale]/feed/feed-shared";
import ErrandServiceIcon from "@/components/errand-service-icon";
import { useOrderErrorText } from "@/components/orders/order-bits";
import OrderPhotos, { type OrderPhoto } from "@/components/orders/order-photos";

// "2026-11-03T15:30" for a datetime-local input, in the phone's own time zone.
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
/** From now to 30 days ahead, as the date picker's limits. */
const scheduleRange = () => ({ min: localInput(new Date()), max: localInput(new Date(Date.now() + 30 * 86_400_000)) });
const isPast = (local: string) => Date.parse(local) <= Date.now();

type Place = { governorateId: string | null; districtId: string | null; areaId: string | null; detail: string };
const emptyPlace: Place = { governorateId: null, districtId: null, areaId: null, detail: "" };

/** Answers carried over from the Delivery & Errands request just filled in. */
export type OrderPrefill = {
  service: ErrandService;
  description: string;
  pickup: Place;
  dropoffDetail: string;
  timing: "asap" | "scheduled";
  scheduledAt: string;
  budget: string;
  /** "Order again": the places of an earlier order, exactly. */
  dropoff?: Place;
  pickupMap?: MapPlace;
  dropoffMap?: MapPlace;
  again?: boolean;
  autoAccept?: boolean;
};

type Missing = "description" | "name" | "pickup" | "dropoff";
type Draft = {
  service: ErrandService;
  description: string;
  timing: "asap" | "scheduled";
  scheduledAt: string;
  budget: string;
  fullName: string;
  pickup: Place;
  dropoff: Place;
  pickupMap: MapPlace;
  dropoffMap: MapPlace;
  photos?: OrderPhoto[];
};
/** A rider the customer can send the order to themselves. */
type Rider = { profileId: string; name: string; photoUrl: string | null; rating: { average: number | null; count: number }; distanceKm: number | null };

/** Closer than this, both ends are the same spot. */
const SAME_SPOT_KM = 0.05;

type Step = 1 | 2 | 3;
/** Which step each missing answer is on. */
const STEP_OF: Record<Missing, Step> = { description: 1, name: 1, pickup: 2, dropoff: 2 };

/**
 * A new Delivery & Errands order, in three short steps: what (the service
 * and a line about it), where (pickup and drop-off), then when, who gets
 * it and a summary before sending. One long page made it feel like a form.
 */
export default function NewOrderForm({ prefill = null, needsName = false, userId }: { prefill?: OrderPrefill | null; needsName?: boolean; userId: string }) {
  const t = useTranslations("Orders");
  const ts = useTranslations("ErrandServices");
  const tp = useTranslations("PlacePicker");
  const router = useRouter();
  const errorText = useOrderErrorText();
  const [service, setService] = useState<ErrandService>(prefill?.service ?? "delivery");
  const [description, setDescription] = useState(prefill?.description ?? "");
  const [pickup, setPickup] = useState<Place>(prefill?.pickup ?? emptyPlace);
  const [dropoff, setDropoff] = useState<Place>(prefill?.dropoff ?? (prefill ? { ...emptyPlace, detail: prefill.dropoffDetail } : emptyPlace));
  const [timing, setTiming] = useState<"asap" | "scheduled">(prefill?.timing ?? "asap");
  const [scheduledAt, setScheduledAt] = useState(prefill?.scheduledAt ?? "");
  const [range, setRange] = useState<{ min: string; max: string } | null>(null);
  const [budget, setBudget] = useState(prefill?.budget ?? "");
  // A new customer: the order makes their request, so it needs their name.
  const [fullName, setFullName] = useState("");
  const [askName, setAskName] = useState(needsName);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const needsDropoff = (NEEDS_DROPOFF as readonly string[]).includes(service);
  // With a Google Maps key: exact places on a map (From and To, each
  // anywhere). Without one: the area search, as before.
  const useMap = mapsEnabled();
  const [pickupMap, setPickupMap] = useState<MapPlace>(prefill?.pickupMap ?? emptyMapPlace);
  const [dropoffMap, setDropoffMap] = useState<MapPlace>(prefill?.dropoffMap ?? emptyMapPlace);
  const ride = service === "moto_taxi";
  // A photo of what to pick up (or buy): uploaded as chosen, sent with the order.
  const [photos, setPhotos] = useState<OrderPhoto[]>([]);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [missing, setMissing] = useState<Missing | null>(null);
  // Who gets it: the nearest available riders, or one the customer picks.
  const [pickRider, setPickRider] = useState(false);
  // Take the first rider who offers within the budget, instead of choosing.
  const [autoAccept, setAutoAccept] = useState(prefill?.autoAccept ?? false);
  const [riders, setRiders] = useState<Rider[] | null>(null);
  const [riderId, setRiderId] = useState<string | null>(null);
  const [ridersTick, setRidersTick] = useState(0);
  const sections = useRef<Partial<Record<Missing, HTMLElement | null>>>({});
  // Order again: everything's filled in, so straight to the summary and Send.
  const [step, setStep] = useState<Step>(prefill?.again ? 3 : 1);
  const top = useRef<HTMLFormElement>(null);
  const goTo = (next: Step) => {
    setStep(next);
    setError(null);
    requestAnimationFrame(() => top.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  // What's been filled in survives leaving the page and coming back in the
  // same session: this form is too long to ask twice.
  const draftKey = `new-order-draft:${userId}`;
  const draftReady = useRef(false);
  useEffect(() => {
    if (draftReady.current) return;
    if (!prefill) {
      try {
        const raw = sessionStorage.getItem(draftKey);
        const d = raw ? (JSON.parse(raw) as Partial<Draft>) : null;
        if (d) {
          /* eslint-disable react-hooks/set-state-in-effect */
          if (d.service && (ERRAND_SERVICES as readonly string[]).includes(d.service)) setService(d.service);
          setDescription(d.description ?? "");
          setTiming(d.timing === "scheduled" ? "scheduled" : "asap");
          setScheduledAt(d.scheduledAt ?? "");
          setBudget(d.budget ?? "");
          setFullName(d.fullName ?? "");
          if (d.pickup) setPickup(d.pickup);
          if (d.dropoff) setDropoff(d.dropoff);
          if (d.pickupMap) setPickupMap({ ...emptyMapPlace, ...d.pickupMap });
          if (d.dropoffMap) setDropoffMap({ ...emptyMapPlace, ...d.dropoffMap });
          if (Array.isArray(d.photos)) setPhotos(d.photos.filter((p) => typeof p?.path === "string").slice(0, 3));
          /* eslint-enable react-hooks/set-state-in-effect */
        }
      } catch {
        // No draft, then: it's only a convenience.
      }
    }
    draftReady.current = true;
    // On arrival only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!draftReady.current) return;
    try {
      const draft: Draft = { service, description, timing, scheduledAt, budget, fullName, pickup, dropoff, pickupMap, dropoffMap, photos };
      sessionStorage.setItem(draftKey, JSON.stringify(draft));
    } catch {
      // Storage can be off: the form still works.
    }
  }, [draftKey, service, description, timing, scheduledAt, budget, fullName, pickup, dropoff, pickupMap, dropoffMap, photos]);

  // Riders free to take this service, nearest to the pickup first.
  // A pickup typed in by hand has no point: its area, like the no-map form.
  const pickupPoint = placePoint(pickupMap);
  const dropoffPoint = placePoint(dropoffMap);
  const byArea = (districtId: string | null | undefined, areaId: string | null | undefined) => districtId && `districtId=${districtId}${areaId ? `&areaId=${areaId}` : ""}`;
  const pickupKey = useMap
    ? pickupMap.manual
      ? byArea(pickupMap.districtId, pickupMap.areaId)
      : pickupPoint && `lat=${pickupPoint.lat}&lng=${pickupPoint.lng}`
    : byArea(pickup.districtId, pickup.areaId);
  useEffect(() => {
    if (!pickRider || !pickupKey) return;
    let gone = false;
    /* eslint-disable-next-line react-hooks/set-state-in-effect */
    setRiders(null);
    fetch(`/api/errand-orders/riders?service=${service}&${pickupKey}`)
      .then((r) => (r.ok ? r.json() : { riders: [] }))
      .then((d: { riders: Rider[] }) => {
        if (gone) return;
        setRiders(d.riders);
        // Someone picked who can't take this one any more (another service, gone offline).
        setRiderId((id) => (id && d.riders.some((r) => r.profileId === id) ? id : null));
      })
      .catch(() => !gone && setRiders([]));
    return () => {
      gone = true;
    };
  }, [pickRider, pickupKey, service, ridersTick]);
  // How many riders this would reach right now, said before they send it.
  const [reach, setReach] = useState<{ key: string; count: number } | null>(null);
  useEffect(() => {
    if (!pickupKey) return;
    let gone = false;
    const key = `${service}&${pickupKey}`;
    fetch(`/api/errand-orders/riders?reach=1&service=${service}&${pickupKey}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { count?: number } | null) => {
        if (!gone && typeof d?.count === "number") setReach({ key, count: d.count });
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [service, pickupKey]);
  const reachCount = reach && pickupKey && reach.key === `${service}&${pickupKey}` ? reach.count : null;
  const chosenRider = pickRider ? (riders ?? []).find((r) => r.profileId === riderId) ?? null : null;

  /** Takes the person to what's still needed, and says so there. */
  function pointTo(what: Missing) {
    setMissing(what);
    setStep(STEP_OF[what]);
    requestAnimationFrame(() => {
      const el = sections.current[what];
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
      if (what === "description" || what === "name") el?.querySelector<HTMLElement>("textarea, input")?.focus({ preventScroll: true });
    });
  }
  const stillMissing = (what: Missing) => {
    if (missing !== what) return false;
    if (what === "description") return description.trim().length < 3;
    if (what === "name") return fullName.trim().length < 2;
    return what === "pickup" ? !placeReady(pickupMap) : !placeReady(dropoffMap);
  };

  // A typed-in place: its area and landmark, no point. A map place: its point
  // (the district is worked out from it).
  const mapFields = (prefix: "pickup" | "dropoff", m: MapPlace) => ({
    ...(m.manual
      ? { [`${prefix}DistrictId`]: m.districtId, [`${prefix}AreaId`]: m.areaId ?? null, [`${prefix}Detail`]: m.landmark?.trim() || undefined }
      : {}),
    [`${prefix}Point`]: placePoint(m),
    [`${prefix}Address`]: (!m.manual && m.address.trim()) || undefined,
    [`${prefix}Address`]: m.address.trim() || undefined,
    [`${prefix}PlaceName`]: m.name.trim() || undefined,
    [`${prefix}Instructions`]: m.instructions.trim() || undefined,
    [`${prefix}ContactName`]: (!m.manual && m.contactName.trim()) || undefined,
    [`${prefix}ContactPhone`]: m.contactPhone.trim() || undefined,
  });

  /** Moves on only when this step has what it needs. */
  function next() {
    setMissing(null);
    if (step === 1) {
      if (description.trim().length < 3) return pointTo("description");
      if (askName && fullName.trim().length < 2) return pointTo("name");
      return goTo(2);
    }
    if (useMap) {
      if (!placeReady(pickupMap)) return pointTo("pickup");
      if (needsDropoff && !placeReady(dropoffMap)) return pointTo("dropoff");
    } else if (!pickup.districtId || (needsDropoff && !dropoff.districtId)) {
      setError(t("chooseDistrict"));
      return;
    }
    goTo(3);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    // Enter in a field moves on rather than sending half an order.
    if (step < 3) return next();
    setError(null);
    setMissing(null);
    if (description.trim().length < 3) return pointTo("description");
    if (askName && fullName.trim().length < 2) return pointTo("name");
    if (useMap) {
      if (!placeReady(pickupMap)) return pointTo("pickup");
      if (needsDropoff && !placeReady(dropoffMap)) return pointTo("dropoff");
    } else if (!pickup.districtId || (needsDropoff && !dropoff.districtId)) {
      setStep(2);
      setError(t("chooseDistrict"));
      return;
    }
    const places = useMap
      ? { ...mapFields("pickup", pickupMap), ...(needsDropoff ? mapFields("dropoff", dropoffMap) : {}) }
      : {
          pickupDistrictId: pickup.districtId,
          pickupAreaId: pickup.areaId,
          pickupDetail: pickup.detail.trim() || undefined,
          dropoffDistrictId: needsDropoff ? dropoff.districtId : null,
          dropoffAreaId: needsDropoff ? dropoff.areaId : null,
          dropoffDetail: needsDropoff ? dropoff.detail.trim() || undefined : undefined,
        };
    if (pickRider && !chosenRider) {
      setError(t("pickRider"));
      return;
    }
    const takeFirst = !pickRider && autoAccept;
    if (takeFirst && !(Number(budget) > 0)) {
      setError(t("errors.auto_needs_budget"));
      return;
    }
    if (timing === "scheduled" && (!scheduledAt || isPast(scheduledAt))) {
      setError(t("errors.schedule_past"));
      return;
    }
    setSending(true);
    const res = await request("/api/errand-orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        service,
        description: description.trim(),
        ...places,
        timing,
        scheduledAt: timing === "scheduled" && scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
        budgetUsd: budget ? Number(budget) : undefined,
        fullName: askName ? fullName.trim() : undefined,
        providerProfileId: chosenRider?.profileId,
        autoAccept: takeFirst || undefined,
        // A ride has nothing to pick up.
        photoPaths: ride ? [] : photos.map((p) => p.path),
      }),
    });
    const body = await res?.json().catch(() => null);
    setSending(false);
    if (body?.code === "name_required") {
      setAskName(true);
      pointTo("name");
      return;
    }
    if (body?.code === "rider_unavailable") {
      setError(t("riderUnavailable"));
      setRidersTick((n) => n + 1);
      return;
    }
    if (!res?.ok || !body?.order) {
      // A contact number the check refused is on the places step.
      if (body?.code === "invalid_phone" || body?.code === "not_in_lebanon" || body?.code === "choose_from_list") setStep(2);
      if (body?.code === "invalid_description" || body?.code === "contact_info") setStep(1);
      setError(errorText(body));
      return;
    }
    try {
      sessionStorage.removeItem(draftKey);
    } catch {}
    draftReady.current = false;
    celebrate();
    router.push(`/orders/${body.order.id}`);
  }

  // The summary's "from → to": each map place's name or address (without
  // the map, the areas aren't named here -- the line is left out).
  const placeLabel = (m: MapPlace) => m.name.trim() || (m.manual ? m.landmark?.trim() ?? "" : m.address.trim());
  const placesLine = useMap ? [placeLabel(pickupMap), needsDropoff ? placeLabel(dropoffMap) : ""].filter(Boolean).join(" → ") : "";

  // Functional updates: picking an area from the search sets the
  // governorate and then the district in the same click, and the second
  // mustn't overwrite the first.
  const placeFields = (place: Place, set: React.Dispatch<React.SetStateAction<Place>>) => (
    <LocationPicker
      governorateId={place.governorateId}
      districtId={place.districtId}
      areaId={place.areaId}
      detail={place.detail}
      onGovernorate={(id) => set((p) => ({ ...p, governorateId: id, districtId: null, areaId: null }))}
      onArea={(districtId, areaId) => set((p) => ({ ...p, districtId, areaId }))}
      onDetail={(detail) => set((p) => ({ ...p, detail }))}
    />
  );

  return (
    <form ref={top} onSubmit={submit} className="mx-auto flex w-full max-w-2xl scroll-mt-4 flex-col gap-5 px-4 py-6">
      <div>
        {/* The top bar's back arrow leads out; "All orders" made no sense on a first order. */}
        <h1 className="text-2xl font-bold text-ink">{t("newOrder")}</h1>
        {prefill && <p className="mt-1 text-sm text-muted">{prefill.again ? t("prefilledAgainHint") : t("prefilledHint")}</p>}
        <div className="mt-3 flex items-center gap-2" aria-label={t("stepOf", { step, total: 3 })}>
          {[1, 2, 3].map((n) => (
            <span key={n} className={`h-1.5 flex-1 rounded-full ${n <= step ? "bg-primary" : "bg-surface-sunken"}`} />
          ))}
        </div>
        <p className="mt-2 text-sm font-semibold text-ink">{t(`step${step}Title` as "step1Title")}</p>
      </div>

      {step === 1 && (
      <section className="flex flex-col gap-2" role="radiogroup" aria-label={t("service")}>
        {ERRAND_SERVICES.map((s) => (
          <button
            key={s}
            type="button"
            role="radio"
            aria-checked={service === s}
            onClick={() => setService(s)}
            className={ui.card + " flex items-center gap-3 p-3 text-start transition" + (service === s ? " ring-2 ring-primary" : " hover:border-border-strong")}
          >
            <ErrandServiceIcon service={s} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="font-semibold text-ink">{ts(s)}</span>
              <span className="text-sm text-muted">{ts(`${s}Seeker` as "deliverySeeker")}</span>
            </span>
          </button>
        ))}
      </section>
      )}

      {step === 1 && (
      <label ref={(el) => { sections.current.description = el; }} className="flex flex-col gap-2">
        <span className={ui.label}>{t("whatNeeded")}</span>
        <textarea
          dir="auto"
          maxLength={1000}
          rows={3}
          className={ui.input}
          placeholder={ride ? t("whatNeededRidePlaceholder") : t("whatNeededPlaceholder")}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        {stillMissing("description") && <span className="text-sm text-danger">{t("describeNeed")}</span>}
      </label>
      )}

      {step === 1 && !ride && (
        <OrderPhotos
          photos={photos}
          onChange={setPhotos}
          label={t(service === "shopping" ? "errandPhotoShopping" : service === "delivery" ? "errandPhotoPickup" : "errandPhoto")}
          hint={t("errandPhotoHint")}
          onError={setError}
          onUploading={setUploadingPhoto}
        />
      )}

      {step === 1 && askName && (
        <label ref={(el) => { sections.current.name = el; }} className="flex flex-col gap-2">
          <span className={ui.label}>{t("yourName")}</span>
          <input className={ui.input} maxLength={80} autoComplete="name" value={fullName} onChange={(e) => setFullName(e.target.value)} />
          {stillMissing("name") && <span className="text-sm text-danger">{t("enterYourName")}</span>}
        </label>
      )}

      {step === 2 && (useMap ? (
        <>
          <section ref={(el) => { sections.current.pickup = el; }} className={ui.card + " flex flex-col gap-3 p-4" + (stillMissing("pickup") ? " ring-2 ring-danger/50" : "")}>
            <h2 className="font-semibold text-ink">{needsDropoff ? t("mapFrom") : t("mapWhere")}</h2>
            {stillMissing("pickup") && <p className="text-sm text-danger">{tp(pickupMap.manual ? "manualMissing" : needsDropoff ? "pickupMissing" : "placeMissing")}</p>}
            <MapPlacePicker kind="pickup" value={pickupMap} onChange={setPickupMap} ride={ride} />
          </section>
          {needsDropoff && (placeReady(pickupMap) || placeReady(dropoffMap)) && (
            <button
              type="button"
              onClick={() => {
                setPickupMap(dropoffMap);
                setDropoffMap(pickupMap);
              }}
              className={ui.buttonGhost + " -my-2 gap-1.5 self-center"}
            >
              <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M8 4v15M8 4 4.5 7.5M8 4l3.5 3.5M16 20V5M16 20l-3.5-3.5M16 20l3.5-3.5" />
              </svg>
              {tp("swapPlaces")}
            </button>
          )}
          {needsDropoff && (
            <section ref={(el) => { sections.current.dropoff = el; }} className={ui.card + " flex flex-col gap-3 p-4" + (stillMissing("dropoff") ? " ring-2 ring-danger/50" : "")}>
              <h2 className="font-semibold text-ink">{ride ? tp("goingTo") : t("mapTo")}</h2>
              {stillMissing("dropoff") && <p className="text-sm text-danger">{tp(dropoffMap.manual ? "manualMissing" : "dropoffMissing")}</p>}
              <MapPlacePicker kind="dropoff" value={dropoffMap} onChange={setDropoffMap} ride={ride} />
            </section>
          )}
          {needsDropoff && pickupPoint && dropoffPoint && (
            straightLineKm(pickupPoint, dropoffPoint) < SAME_SPOT_KM ? (
              <p className="text-sm font-medium text-warning">{tp("samePlace")}</p>
            ) : (
              <p className="text-sm font-medium text-ink">{tp("distanceAbout", { km: Math.round(straightLineKm(pickupPoint, dropoffPoint) * 10) / 10 })}</p>
            )
          )}
          <p className="-mt-2 text-xs text-muted">{ride ? t("mapPrivacyHintRide") : t("mapPrivacyHint")}</p>
        </>
      ) : (
        <>
          <section className="flex flex-col gap-2">
            <span className={ui.label}>{t("pickup")}</span>
            {placeFields(pickup, setPickup)}
          </section>

          {needsDropoff && (
            <section className="flex flex-col gap-2">
              <span className={ui.label}>{t("dropoff")}</span>
              {placeFields(dropoff, setDropoff)}
            </section>
          )}
          <p className="-mt-2 text-xs text-muted">{t("landmarkHint")}</p>
        </>
      ))}

      {step === 3 && (
        <section className={ui.card + " flex flex-col gap-2 p-4"} aria-label={t("summary")}>
          <div className="flex items-center gap-3">
            <ErrandServiceIcon service={service} className="h-9 w-9" />
            <span className="font-semibold text-ink">{ts(service)}</span>
            <button type="button" onClick={() => goTo(1)} className={ui.link + " ms-auto text-sm"}>
              {t("edit")}
            </button>
          </div>
          <p dir="auto" className="line-clamp-3 text-sm text-ink/90">{description.trim()}</p>
          {!ride && photos.length > 0 && (
            <div className="flex gap-2">
              {photos.map((p) =>
                p.url ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img key={p.path} src={p.url} alt="" className="h-14 w-14 rounded-lg border border-border object-cover" />
                ) : null,
              )}
            </div>
          )}
          {placesLine && (
          <div className="flex items-start gap-2 border-t border-border pt-2 text-sm text-muted">
            <span className="min-w-0 flex-1">{placesLine}</span>
            <button type="button" onClick={() => goTo(2)} className={ui.link + " shrink-0 text-sm"}>
              {t("edit")}
            </button>
          </div>
          )}
        </section>
      )}

      {step === 3 && (
      <>
      <section className="flex flex-col gap-2">
        <span className={ui.label}>{t("when")}</span>
        <div className="flex gap-2">
          <button type="button" aria-pressed={timing === "asap"} className={ui.pill(timing === "asap")} onClick={() => setTiming("asap")}>
            {t("asap")}
          </button>
          <button type="button" aria-pressed={timing === "scheduled"} className={ui.pill(timing === "scheduled")} onClick={() => {
              setTiming("scheduled");
              setRange(scheduleRange());
            }}>
            {t("scheduled")}
          </button>
        </div>
        {timing === "scheduled" && (
          <input
            type="datetime-local"
            required
            className={ui.input}
            min={range?.min}
            max={range?.max}
            onFocus={() => setRange(scheduleRange())}
            value={scheduledAt}
            onChange={(e) => setScheduledAt(e.target.value)}
          />
        )}
        {timing === "scheduled" && (
          <p className="text-xs text-muted">{t("scheduledHint")}</p>
        )}
      </section>

      <label className="flex flex-col gap-2">
        <span className={ui.label}>{t("budget")}</span>
        <input type="number" min={0} max={10000} step="0.5" inputMode="decimal" className={ui.input} value={budget} onChange={(e) => setBudget(e.target.value)} />
      </label>

      {reachCount !== null &&
        (reachCount > 0 ? (
          <p className="flex items-center gap-2 text-sm font-medium text-ink">
            <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-full bg-success" />
            {t("reachSome", { count: reachCount })}
          </p>
        ) : (
          <p className="rounded-2xl bg-warning-soft px-4 py-3 text-sm text-ink">{t("reachNone")}</p>
        ))}

      <section className="flex flex-col gap-2">
        <span className={ui.label}>{t("sendTo")}</span>
        <div className="flex flex-wrap gap-2">
          <button type="button" aria-pressed={!pickRider} className={ui.pill(!pickRider)} onClick={() => {
              setPickRider(false);
              setError(null);
            }}>
            {t("sendToNearest")}
          </button>
          <button type="button" aria-pressed={pickRider} className={ui.pill(pickRider)} onClick={() => setPickRider(true)}>
            {t("sendToChosen")}
          </button>
        </div>
        {pickRider &&
          (!pickupKey ? (
            <p className="text-sm text-muted">{t("ridersNeedPickup")}</p>
          ) : riders === null ? (
            <p className="text-sm text-muted">{t("ridersLoading")}</p>
          ) : riders.length === 0 ? (
            <p className="text-sm text-muted">{t("ridersNone")}</p>
          ) : (
            <>
              <div role="radiogroup" aria-label={t("sendToChosen")} className="-m-1 flex max-h-80 flex-col gap-2 overflow-y-auto p-1">
                {riders.map((r) => (
                  <button
                    key={r.profileId}
                    type="button"
                    role="radio"
                    aria-checked={riderId === r.profileId}
                    onClick={() => {
                      setRiderId(r.profileId);
                      setError(null);
                    }}
                    className={ui.card + " flex items-center gap-3 p-3 text-start" + (riderId === r.profileId ? " ring-2 ring-primary" : "")}
                  >
                    <Avatar photoUrl={r.photoUrl} name={r.name} size={40} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium text-ink">{r.name}</span>
                      <span className="text-xs text-muted">
                        {[r.rating.average !== null ? `★ ${r.rating.average.toFixed(1)} (${r.rating.count})` : null, r.distanceKm !== null ? t("askedKm", { km: r.distanceKm }) : null]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
              <p className="text-xs text-muted">{t("chosenHint")}</p>
            </>
          ))}
        {!pickRider && (
          <div className="flex flex-col gap-2 pt-1">
            <span className={ui.label}>{t("howToChoose")}</span>
            <div className="flex flex-wrap gap-2">
              <button type="button" aria-pressed={!autoAccept} className={ui.pill(!autoAccept)} onClick={() => setAutoAccept(false)}>
                {t("chooseMyself")}
              </button>
              <button type="button" aria-pressed={autoAccept} className={ui.pill(autoAccept)} onClick={() => setAutoAccept(true)}>
                {t("takeFirst")}
              </button>
            </div>
            <p className="text-xs text-muted">
              {!autoAccept ? t("chooseMyselfHint") : Number(budget) > 0 ? t("takeFirstHint", { budget: Number(budget) }) : t("takeFirstNeedsBudget")}
            </p>
          </div>
        )}
      </section>
      </>
      )}

      {error && <p className="text-sm text-danger">{error}</p>}
      <div className="flex items-center gap-3">
        {step > 1 && (
          <button type="button" onClick={() => goTo((step - 1) as Step)} className={ui.buttonSecondary}>
            {t("stepBack")}
          </button>
        )}
        {/* Separate keys: the same button turning into Send during the tap
            that reached step 3 would send the order straight away. */}
        {step < 3 ? (
          <button key="next" type="button" onClick={next} className={ui.buttonPrimary + " flex-1"}>
            {t("stepNext")}
          </button>
        ) : (
          <button key="send" type="submit" disabled={sending || uploadingPhoto} className={ui.buttonPrimary + " flex-1"}>
            {sending ? t("placing") : chosenRider ? t("placeOrderTo", { name: chosenRider.name }) : t("placeOrder")}
          </button>
        )}
      </div>
    </form>
  );
}
