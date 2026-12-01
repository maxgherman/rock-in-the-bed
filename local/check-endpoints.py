"""Small signed endpoint checks; credentials remain in memory, never in output."""
import argparse
import datetime
import hashlib
import hmac
import json
from pathlib import Path
import subprocess
import urllib.error
import urllib.request


def signed_request(credentials, region, service, host, path, body=None):
    payload = b"" if body is None else json.dumps(body).encode()
    timestamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    date = timestamp[:8]
    headers = {"content-type": "application/json", "host": host, "x-amz-date": timestamp}
    if credentials.get("SessionToken"):
        headers["x-amz-security-token"] = credentials["SessionToken"]
    names = ";".join(sorted(headers))
    canonical_headers = "".join(f"{key}:{headers[key]}\n" for key in sorted(headers))
    method = "GET" if body is None else "POST"
    canonical = "\n".join([method, path, "", canonical_headers, names, hashlib.sha256(payload).hexdigest()])
    scope = f"{date}/{region}/{service}/aws4_request"
    to_sign = "\n".join(["AWS4-HMAC-SHA256", timestamp, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    key = ("AWS4" + credentials["SecretAccessKey"]).encode()
    for component in [date, region, service, "aws4_request"]:
        key = hmac.new(key, component.encode(), hashlib.sha256).digest()
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    headers["Authorization"] = f"AWS4-HMAC-SHA256 Credential={credentials['AccessKeyId']}/{scope}, SignedHeaders={names}, Signature={signature}"
    url = f"https://{host}{path}"
    request = urllib.request.Request(url, data=None if body is None else payload, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            status, response_headers, raw = response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        status, response_headers, raw = error.code, error.headers, error.read()
    parsed = json.loads(raw)
    result = {"timestamp": timestamp, "url": url, "model": (body or {}).get("model"), "status": status,
              "requestId": response_headers.get("x-amzn-requestid") or response_headers.get("x-amzn-request-id") or response_headers.get("x-request-id")}
    if status >= 400:
        result["error"] = parsed
    elif body is None:
        result["modelIds"] = [item.get("id") for item in parsed.get("data", [])]
    else:
        result["responseModel"] = parsed.get("model")
        result["responseStatus"] = parsed.get("status")
        result["usage"] = parsed.get("usage")
        result["outputTypes"] = [item.get("type") for item in parsed.get("output", [])]
        result["outputText"] = "".join(part.get("text", "") for item in parsed.get("output", [])
                                      if item.get("type") == "message" for part in item.get("content", [])
                                      if part.get("type") == "output_text")
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", default="dev")
    parser.add_argument("--region", default="us-east-1")
    parser.add_argument("--output", required=True)
    parser.add_argument("--responses-endpoint", choices=["runtime", "mantle", "both"], default="both")
    parser.add_argument("--model", action="append", help="Base model ID; repeat for multiple models")
    args = parser.parse_args()
    resolved = subprocess.run(["aws", "configure", "export-credentials", "--profile", args.profile, "--format", "process"],
                              capture_output=True, check=True, timeout=20)
    credentials = json.loads(resolved.stdout)
    checks = []
    checks.append(signed_request(credentials, args.region, "bedrock-mantle",
                                f"bedrock-mantle.{args.region}.api.aws", "/v1/models"))
    print(json.dumps(checks[-1], indent=2), flush=True)
    for endpoint in ["runtime", "mantle"]:
        if args.responses_endpoint not in [endpoint, "both"]:
            continue
        service = "bedrock" if endpoint == "runtime" else "bedrock-mantle"
        host = f"bedrock-runtime.{args.region}.amazonaws.com" if endpoint == "runtime" else f"bedrock-mantle.{args.region}.api.aws"
        for base_model in args.model or ["openai.gpt-6-sol", "openai.gpt-5.6-luna"]:
            oss = base_model in ["openai.gpt-oss-20b", "openai.gpt-oss-120b"]
            if oss and endpoint == "runtime":
                raise ValueError("GPT-OSS Responses requires --responses-endpoint mantle")
            model = f"global.{base_model}" if endpoint == "runtime" else base_model
            body = {"model": model, "input": "Reply with exactly OK.", "max_output_tokens": 256 if oss else 32}
            if oss:
                body["reasoning"] = {"effort": "low"}
            result = signed_request(credentials, args.region, service, host, "/v1/responses" if oss else "/openai/v1/responses", body)
            checks.append(result)
            print(json.dumps(result, indent=2), flush=True)
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps({"profile": args.profile, "region": args.region, "checks": checks}, indent=2) + "\n")


if __name__ == "__main__":
    main()
