import asyncio
import ipaddress
import re
import socket
from urllib.parse import urljoin, urlsplit

import httpx
from bs4 import BeautifulSoup
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from billing import router as billing_router

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(billing_router)


class ScrapeRequest(BaseModel):
    Url: str


ALLOWED_FASHION_DOMAINS = ("zara.com", "asos.com", "hm.com", "nike.com", "uniqlo.com")
FASHION_KEYWORDS = ("shirt", "jeans", "dress", "jacket", "shoes", "apparel", "clothing")
FASHION_KEYWORD_FORMS = {
    "shirt": ("shirt", "shirts"),
    "jeans": ("jeans",),
    "dress": ("dress", "dresses"),
    "jacket": ("jacket", "jackets"),
    "shoes": ("shoe", "shoes"),
    "apparel": ("apparel",),
    "clothing": ("clothing",),
}
BLACKLISTED_CATEGORIES = ("laptop", "smartphone", "furniture", "appliance", "automotive")


async def validate_public_url(url: str) -> str:
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError as error:
        raise HTTPException(status_code=400, detail="Url is invalid.") from error

    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise HTTPException(status_code=400, detail="Url must be an HTTP or HTTPS address.")
    if parsed.username or parsed.password:
        raise HTTPException(status_code=400, detail="Urls containing credentials are not allowed.")
    if port not in (None, 80, 443):
        raise HTTPException(status_code=400, detail="Only standard HTTP and HTTPS ports are allowed.")

    hostname = parsed.hostname.rstrip(".")
    try:
        address_info = await asyncio.to_thread(
            socket.getaddrinfo, hostname, port or (443 if parsed.scheme == "https" else 80)
        )
    except socket.gaierror as error:
        raise HTTPException(status_code=400, detail="Url hostname could not be resolved.") from error

    addresses = {entry[4][0] for entry in address_info}
    if not addresses or any(not ipaddress.ip_address(address).is_global for address in addresses):
        raise HTTPException(status_code=400, detail="Url must resolve only to public IP addresses.")

    return url


def absolute_image_url(candidate: str | None, page_url: str) -> str | None:
    if not candidate:
        return None

    image_url = urljoin(page_url, candidate.strip())
    parsed = urlsplit(image_url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return None
    return image_url


def is_whitelisted_fashion_domain(hostname: str) -> bool:
    normalized_host = hostname.casefold().rstrip(".")
    return any(
        normalized_host == domain or normalized_host.endswith(f".{domain}")
        for domain in ALLOWED_FASHION_DOMAINS
    )


def validate_fashion_metadata(soup: BeautifulSoup, hostname: str) -> None:
    if is_whitelisted_fashion_domain(hostname):
        return

    metadata_values = [
        soup.title.get_text(" ", strip=True) if soup.title else "",
    ]
    for meta in soup.find_all("meta"):
        name = meta.get("name")
        content = meta.get("content")
        if not isinstance(name, str) or not isinstance(content, str):
            continue
        if name.casefold() in {"description", "keywords"}:
            metadata_values.append(content)

    searchable_text = " ".join(metadata_values).casefold()
    if any(
        re.search(rf"\b{re.escape(category)}s?\b", searchable_text)
        for category in BLACKLISTED_CATEGORIES
    ):
        raise HTTPException(
            status_code=400,
            detail=(
                "This page appears to be about a non-apparel category. "
                "Please use a fashion or clothing product page."
            ),
        )

    if not any(
        re.search(
            rf"\b(?:{'|'.join(re.escape(form) for form in FASHION_KEYWORD_FORMS[keyword])})\b",
            searchable_text,
        )
        for keyword in FASHION_KEYWORDS
    ):
        raise HTTPException(
            status_code=400,
            detail=(
                "We couldn't verify this as a fashion page. Try a page mentioning "
                "clothing, apparel, shoes, or a specific garment."
            ),
        )


@app.post("/api/scrape-outfit", response_model=str)
async def scrape_outfit(request: ScrapeRequest) -> str:
    page_url = await validate_public_url(request.Url)

    try:
        async with httpx.AsyncClient(
            timeout=15.0,
            follow_redirects=False,
            headers={"User-Agent": "OutfitImageScraper/1.0"},
        ) as client:
            response = await client.get(page_url)
            response.raise_for_status()
    except httpx.HTTPStatusError as error:
        raise HTTPException(
            status_code=502, detail=f"The page returned HTTP {error.response.status_code}."
        ) from error
    except httpx.RequestError as error:
        raise HTTPException(status_code=502, detail="The page could not be fetched.") from error

    soup = BeautifulSoup(response.text, "html.parser")
    hostname = urlsplit(page_url).hostname or ""
    validate_fashion_metadata(soup, hostname)

    og_image = soup.find("meta", attrs={"property": "og:image"})
    image_url = absolute_image_url(
        og_image.get("content") if og_image else None,
        str(response.url),
    )
    if image_url:
        return image_url

    for image in soup.find_all("img"):
        image_url = absolute_image_url(image.get("src"), str(response.url))
        if image_url:
            return image_url

    raise HTTPException(status_code=404, detail="No product image was found on the page.")
