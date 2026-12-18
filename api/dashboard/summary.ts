type ApiRequest = {
  method?: string;
};

type ApiResponse = {
  setHeader(name: string, value: string): void;
  status(code: number): ApiResponse;
  json(body: unknown): void;
};

export default function handler(req: ApiRequest, res: ApiResponse): void {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    res.status(405).json({error: 'Method not allowed'});
    return;
  }

  res.status(200).json({
    data_available: false,
    reason: 'backend_not_configured',
    message:
      'The dashboard API is deployed, but this repository does not include the database and service modules needed to load invoice data.',
  });
}
