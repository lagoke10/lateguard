import { NextResponse } from "next/server";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept-Encoding",
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function GET() {
  return NextResponse.json(
    {
      rules: [
        { pathPattern: "/blink/*", apiPath: "/api/actions/pay/*" },
        { pathPattern: "/invoice/*", apiPath: "/api/actions/pay/*" },
      ],
    },
    { headers: CORS }
  );
}
