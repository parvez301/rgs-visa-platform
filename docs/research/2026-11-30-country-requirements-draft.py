"""Draft per-country requirement checklists (Indian passport, tourist trip) for
the CRM-only Config rows. A starting point for ops to verify and edit."""
import csv, subprocess, sys

rows_raw = sys.stdin.read().strip().split(";")
countries = [r.split("|", 1) for r in rows_raw if r]

PASSPORT_SHORT = "Passport (valid 6+ months, 2 blank pages)"
FREE = [PASSPORT_SHORT, "Return or onward flight ticket", "Hotel booking or address of stay",
        "Proof of funds (bank statement, last 3 months)"]
VOA = FREE + ["Passport-size photographs (2)", "Visa fee (cash, USD or local currency)"]
E_VISA = ["Passport bio page scan", "Digital passport-size photo (white background)",
          "Return flight ticket", "Hotel booking", "Bank statement (last 3 months)", "Travel itinerary"]
EMBASSY = ["Passport (original, valid 6+ months, 2 blank pages)", "Old passports (if any)",
           "Visa application form (signed)", "Passport-size photographs (2, white background)",
           "Cover letter (purpose and dates of travel)", "Bank statements (last 6 months, signed and stamped)",
           "Income tax returns (last 3 years)", "Salary slips (last 3 months) or business proof",
           "Employment letter / NOC or company registration", "Return flight reservation",
           "Hotel booking", "Day-by-day itinerary"]
SCHENGEN = EMBASSY + ["Travel insurance (min EUR 30,000, valid in all Schengen states)"]
REMOTE = ["Passport (valid 6+ months)", "Expedition or tour operator booking confirmation",
          "Permit arranged through the operator's national authority",
          "Travel and medical evacuation insurance"]

def parent(country):
    return [PASSPORT_SHORT, f"Valid {country} visa (or territory visa, as advised)",
            "Return flight ticket", "Hotel booking", "Bank statement (last 6 months)"]

CATEGORY = {}
def put(category, codes):
    for code in codes.split():
        assert code not in CATEGORY, code
        CATEGORY[code] = category

put("FREE", "BT BB DM GD HT JM KN VC TT MS FM NU CK MU SN SV KZ MO QA TN SZ AO FJ WS SB SC MZ")
put("VOA", "BO CV KM GW MR PW MH TV SO TL ZW MG RW LA LC NI TO VU GM")
put("E_VISA", "IR DJ MM JO BH KW OM SA IQ TJ KG UZ MN MD BY RU MA SS ET BW LS MW CD GA GQ BF GN SL CI TG BJ ST BR CO EC SR CU AG TW PG NA BI")
put("EMBASSY", "AF BD BN PK TM IL PS LB SY YE UA AL BA ME MK RS DZ LY SD ER ZA CG CF CM TD NE ML LR GH AR CL PE UY PY VE GY CR PA HN GT BZ MX DO BS KI NR IE CY")
put("SCHENGEN", "AT BE BG HR CZ DK EE FI GR HU IS LI LT LU LV MT NO PL PT RO SE SI SK CH ES MC SM VA AD AX")
put("REMOTE", "AQ BV HM GS TF")
PARENTS = {
    "United Kingdom": "AI BM KY VG TC FK GI SH IO PN GG JE IM",
    "France": "BL MF GF GP MQ NC PF PM RE WF YT",
    "Netherlands (Dutch Caribbean)": "AW CW SX BQ",
    "United States": "AS GU MP PR VI UM",
    "Denmark (Greenland / Faroe)": "GL FO",
    "Norway (Schengen transit)": "SJ",
    "Australia": "CC CX NF",
    "New Zealand": "TK",
    "Morocco": "EH",
}
for parent_name, codes in PARENTS.items():
    put("PARENT:" + parent_name, codes)
put("SPECIAL_IN", "IN")
put("SPECIAL_KP", "KP")

EXTRA = {
    "CU": ["Cuban tourist card"],
    "RU": ["Russian e-visa printout"],
    "IL": ["Travel insurance"],
    "AE": [],
}

def checklist(code):
    category = CATEGORY[code]
    if category == "FREE": labels = list(FREE)
    elif category == "VOA": labels = list(VOA)
    elif category == "E_VISA": labels = list(E_VISA)
    elif category == "EMBASSY": labels = list(EMBASSY)
    elif category == "SCHENGEN": labels = list(SCHENGEN)
    elif category == "REMOTE": labels = list(REMOTE)
    elif category.startswith("PARENT:"): labels = parent(category.split(":", 1)[1])
    elif category == "SPECIAL_IN":
        labels = ["Passport (Indian nationals: no visa needed)", "OCI card or Indian e-Visa (foreign nationals)"]
    else:
        labels = ["Passport (valid 6+ months)", "Approved tour operator invitation (tourist entry restricted: check before accepting)"]
    labels += [label for label in EXTRA.get(code, []) if label not in labels]
    assert len({label.lower() for label in labels}) == len(labels), code
    assert not any(c in label for label in labels for c in ";|\\"), code
    return labels

missing = [code for code, _ in countries if code not in CATEGORY]
extra = sorted(set(CATEGORY) - {code for code, _ in countries})
assert not missing, f"unclassified: {missing}"
assert not extra, f"not CRM-only rows: {extra}"

headers = ["countryCode", "productCode", "countryName", "visaType", "region", "tier", "validityDays",
           "stayDays", "entry", "governmentFeeInr", "serviceFeeInr", "processingDays",
           "requiredDocuments", "active", "officialUrl", "hidden", "draftBasis"]
writer = csv.writer(sys.stdout, lineterminator="\n")
writer.writerow(headers)
for code, name in countries:
    basis = CATEGORY[code].replace("PARENT:", "Territory of ")
    writer.writerow([code, f"{code}_COUNTRY", name, "", "", "", "", "", "", "", "", "",
                     ";".join(checklist(code)), "false", "", "false", basis])
