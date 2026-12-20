import { Controller, Get } from '@nestjs/common';
import { CategoriesService } from './categories.service';
import { Public } from '../auth/roles.decorator';
import { PublicCache } from '../../common/decorators/public-cache.decorator';
import { ApiTags } from '@nestjs/swagger';

@ApiTags('categories')
@Controller('categories')
export class CategoriesController {
  constructor(private readonly categoriesService: CategoriesService) {}

  @Public() // La liste des catégories doit être accessible publiquement
  @PublicCache(3600, 86400)
  @Get()
  findAll() {
    return this.categoriesService.findAll();
  }
}
