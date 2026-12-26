"use server";

import { headers } from "next/headers";
import { renderSVG } from "uqr";
import { lanAddresses, newPairingLink, PHONE_PORT, phoneAppFile, phoneStatus, removeDevice, REMOTE_HEADER, setPhoneEnabled, type PhoneStatus } from "@/server/phone/gateway";

export type PhoneView = (PhoneStatus & { remote: false; app: boolean }) | { remote: true };

/** Phones manage nothing here: pairing and removing phones is done on the laptop only. */
async function fromPhone(): Promise<boolean> {
  return Boolean((await headers()).get(REMOTE_HEADER));
}
async function laptopOnly() {
  if (await fromPhone()) throw new Error("Manage phones from your laptop.");
}

export async function getPhoneView(): Promise<PhoneView> {
  if (await fromPhone()) return { remote: true };
  return { ...phoneStatus(), remote: false, app: phoneAppFile() !== null };
}

export async function turnPhoneAccess(on: boolean): Promise<void> {
  await laptopOnly();
  setPhoneEnabled(on);
}

export async function makePairingCode(address: string): Promise<{ link: string; svg: string }> {
  await laptopOnly();
  const link = newPairingLink(address);
  return { link, svg: renderSVG(link, { ecc: "M", border: 2 }) };
}

/** A QR code for downloading the OpenDot Android app from this computer. */
export async function makeAppCode(address: string): Promise<{ link: string; svg: string }> {
  await laptopOnly();
  if (!lanAddresses().includes(address)) throw new Error("That address is not on this computer any more.");
  if (!phoneAppFile()) throw new Error("The phone app is not included in this build.");
  const link = `https://${address}:${PHONE_PORT}/opendot.apk`;
  return { link, svg: renderSVG(link, { ecc: "M", border: 2 }) };
}

export async function forgetPhone(id: string): Promise<void> {
  await laptopOnly();
  removeDevice(id);
}
