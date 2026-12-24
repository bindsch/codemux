"""A stand-in for httpx: the helper replaces Client.send before any request."""


class Request:
    def __init__(self, method, url, content=None):
        self.method = method
        self.url = url
        self.content = content


class Client:
    def send(self, request, *args, **kwargs):
        raise AssertionError("the helper must replace Client.send before litellm is used")


class AsyncClient:
    async def send(self, request, *args, **kwargs):
        raise AssertionError("the helper must replace AsyncClient.send before litellm is used")
