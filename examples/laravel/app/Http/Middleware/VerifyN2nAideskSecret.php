<?php

declare(strict_types=1);

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * Verifies the shared secret sent by n2n-aidesk as `Authorization: Bearer <secret>`.
 */
class VerifyN2nAideskSecret
{
    public function handle(Request $request, Closure $next): Response
    {
        $expected = (string) config('services.n2n_aidesk.secret', '');
        $provided = (string) ($request->bearerToken() ?? '');

        if ($expected === '' || $provided === '' || ! hash_equals($expected, $provided)) {
            return response()->json(['error' => 'Unauthorized'], 401);
        }

        return $next($request);
    }
}
