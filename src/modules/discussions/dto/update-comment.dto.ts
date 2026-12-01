import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class UpdateCommentDto {
  @IsString()
  @IsNotEmpty({ message: '비밀번호를 입력해 주세요.' })
  @MinLength(4, { message: '비밀번호는 4자 이상이어야 합니다.' })
  @MaxLength(64, { message: '비밀번호는 64자까지 입력할 수 있습니다.' })
  @ApiProperty({
    minLength: 4,
    maxLength: 64,
    format: 'password',
    writeOnly: true,
  })
  password: string;

  @IsString()
  @IsNotEmpty({ message: '수정할 의견 본문을 입력해 주세요.' })
  @MinLength(2, { message: '의견 본문은 2자 이상이어야 합니다.' })
  @MaxLength(5000, { message: '의견 본문은 5000자까지 입력할 수 있습니다.' })
  @ApiProperty({ minLength: 2, maxLength: 5000 })
  content: string;
}
